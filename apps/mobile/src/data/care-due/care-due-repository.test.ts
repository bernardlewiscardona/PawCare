import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { createPrescriptionRepository } from '../prescriptions/prescription-repository';
import { createDoseRepository } from '../doses/dose-repository';
import { createVaccineRepository } from '../vaccines/vaccine-repository';
import { createRemindersRepository } from '../reminders/reminders-repository';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CareDueItem, CreatePrescriptionInput } from '../types';
import { createCareDueRepository } from './care-due-repository';

// Manila is UTC+8. Doses at 08:00 and 20:00 Manila = 00:00Z and 12:00Z.
const FIRST_PASS = '2026-12-03T02:00:00.000Z';
// 10:00 on 5 Dec in Manila.
const NOW = '2026-12-05T02:00:00.000Z';
const D3_EVE = '2026-12-03T12:00:00.000Z';
const D4_MORNING = '2026-12-04T00:00:00.000Z';
const D5_LATER = '2026-12-05T12:00:00.000Z';

async function setup(now = NOW) {
  const data = await openReadyTestData({ now: new Date(FIRST_PASS) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const depsAt = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  const rx = async (over: Partial<CreatePrescriptionInput> = {}) => {
    const p = await data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-01',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      ...over,
    });
    await createRemindersRepository(data.db, depsAt(FIRST_PASS), data.ownerId).reconcile();
    return p;
  };
  const vaccine = (nextDueOn: string, petId = pet.id) =>
    data.vaccines.create({
      petId,
      vaccineName: `V ${nextDueOn}`,
      administeredOn: '2026-11-01',
      nextDueOn,
    });
  const at = (iso: string) => createCareDueRepository(data.db, depsAt(iso), data.ownerId);
  const careDue = at(now);
  const doses = createDoseRepository(data.db, depsAt(now), data.ownerId);
  const stopper = createPrescriptionRepository(data.db, depsAt(now), data.ownerId);
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(
      ['pets', 'care_records', 'prescriptions', 'dose_occurrences', 'dose_logs', 'owners'],
      (c) => c.run(query, params),
    );
  const idOf = async (scheduledAt: string, prescriptionId?: string) =>
    (await data.db.read((c) =>
      c.get<{ id: string }>(
        `SELECT id FROM dose_occurrences WHERE scheduled_at_utc = ?
           AND (? IS NULL OR prescription_id = ?)`,
        [scheduledAt, prescriptionId ?? null, prescriptionId ?? null],
      ),
    ))!.id;
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DataError);
    return error as DataError;
  };
  return { ...data, pet, rx, vaccine, careDue, at, doses, stopper, sql, idOf, failure };
}

/** The full scenario: one prescription and four vaccines. */
async function scenario() {
  const t = await setup();
  const p = await t.rx();
  const v1 = await t.vaccine('2026-12-01');
  const v2 = await t.vaccine('2026-12-05');
  const v3 = await t.vaccine('2027-01-04');
  await t.vaccine('2027-01-05');
  return { ...t, p, v1, v2, v3 };
}

const shape = (items: CareDueItem[]) =>
  items.map((i) => {
    if (i.kind === 'VACCINE_DUE') return `${i.kind} ${i.dueOn} ${i.group}`;
    if (i.kind === 'OVERDUE_DOSES') return `${i.kind} ${i.count} ${i.oldestScheduledAt}`;
    return `${i.kind} ${i.scheduledAt} ${i.group}`;
  });

describe('careDue.list', () => {
  it('lists overdue, today and upcoming in order', async () => {
    const { careDue, p, v1, v2, v3, pet } = await scenario();
    const { data, nextCursor } = await careDue.list();
    expect(nextCursor).toBeNull();
    expect(shape(data)).toEqual([
      'VACCINE_DUE 2026-12-01 OVERDUE',
      `OVERDUE_DOSES 4 ${D3_EVE}`,
      'VACCINE_DUE 2026-12-05 TODAY',
      `DOSE ${D5_LATER} TODAY`,
      'VACCINE_DUE 2027-01-04 UPCOMING',
    ]);
    expect(data[0]).toMatchObject({
      petId: pet.id,
      petName: 'Mochi',
      vaccinationId: v1.id,
      vaccineName: 'V 2026-12-01',
    });
    expect(data[0]!.id).toBe(v1.nextDue!.id);
    expect(data[1]).toMatchObject({
      id: p.id,
      prescriptionId: p.id,
      petId: pet.id,
      petName: 'Mochi',
      medicationName: 'Apoquel',
      timeZone: 'Asia/Manila',
      group: 'OVERDUE',
    });
    expect(data[2]).toMatchObject({ vaccinationId: v2.id });
    expect(data[3]).toMatchObject({
      prescriptionId: p.id,
      medicationName: 'Apoquel',
      timeZone: 'Asia/Manila',
      petName: 'Mochi',
    });
    expect(data[4]).toMatchObject({ vaccinationId: v3.id });
  });

  it('keeps a dose at its exact time and counts it overdue a millisecond later', async () => {
    const { at } = await scenario();
    const exact = (await at('2026-12-05T12:00:00.000Z').list()).data;
    expect(exact.some((i) => i.kind === 'DOSE')).toBe(true);
    const after = (await at('2026-12-05T12:00:00.001Z').list()).data;
    expect(after.some((i) => i.kind === 'DOSE')).toBe(false);
    expect(after.find((i) => i.kind === 'OVERDUE_DOSES')).toMatchObject({ count: 5 });
  });

  it.each(['TAKEN', 'SKIPPED'] as const)('drops a dose once it is logged %s', async (status) => {
    const { careDue, doses, idOf } = await scenario();
    await doses.log({ doseId: await idOf(D4_MORNING), status });
    const row = (await careDue.list()).data.find((i) => i.kind === 'OVERDUE_DOSES');
    expect(row).toMatchObject({ count: 3, oldestScheduledAt: D3_EVE });
  });

  it('moves the oldest scheduled time when the oldest dose is logged', async () => {
    const { careDue, doses, idOf } = await scenario();
    await doses.log({ doseId: await idOf(D3_EVE), status: 'TAKEN' });
    const row = (await careDue.list()).data.find((i) => i.kind === 'OVERDUE_DOSES');
    expect(row).toMatchObject({ count: 3, oldestScheduledAt: D4_MORNING });
  });

  it('has no overdue row once everything is logged', async () => {
    const { careDue, doses, idOf } = await scenario();
    for (const t of [D3_EVE, D4_MORNING, '2026-12-04T12:00:00.000Z', '2026-12-05T00:00:00.000Z']) {
      await doses.log({ doseId: await idOf(t), status: 'TAKEN' });
    }
    expect((await careDue.list()).data.some((i) => i.kind === 'OVERDUE_DOSES')).toBe(false);
  });

  it('gives each prescription its own overdue row', async () => {
    const t = await setup();
    const a = await t.rx();
    const b = await t.rx({ medicationName: 'Cerenia' });
    const rows = (await t.careDue.list()).data.filter((i) => i.kind === 'OVERDUE_DOSES');
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(rows.map((r) => r.kind === 'OVERDUE_DOSES' && r.count)).toEqual([4, 4]);
  });

  it("uses the owner's zone for vaccines, not UTC", async () => {
    // 01:00 on 5 Dec in Manila, but still 4 Dec in UTC.
    const late = '2026-12-04T17:00:00.000Z';
    const t = await setup(late);
    await t.vaccine('2026-12-04');
    await t.vaccine('2026-12-05');
    expect(shape((await t.careDue.list()).data)).toEqual([
      'VACCINE_DUE 2026-12-04 OVERDUE',
      'VACCINE_DUE 2026-12-05 TODAY',
    ]);
    const vaccines = createVaccineRepository(
      t.db,
      { ...t.deps, now: () => new Date(late) },
      t.ownerId,
    );
    const open = await vaccines.listOpenDueItems(t.pet.id);
    expect(open.map((i) => [i.dueOn, i.overdue])).toEqual([
      ['2026-12-04', true],
      ['2026-12-05', false],
    ]);
  });

  it('lists every open due item of the same vaccine, on one pet and on two', async () => {
    const t = await setup();
    const rex = await t.pets.create({ name: 'Rex', species: 'DOG' });
    const give = (petId: string, administeredOn: string, nextDueOn: string) =>
      t.vaccines.create({ petId, vaccineName: 'Rabies', administeredOn, nextDueOn });
    const a = await give(t.pet.id, '2026-10-01', '2026-12-10');
    const b = await give(t.pet.id, '2026-10-02', '2026-12-12');
    const c = await give(rex.id, '2026-10-01', '2026-12-10');
    const ids = (await t.careDue.list()).data.map((i) => i.id);
    expect(ids).toHaveLength(3);
    expect(ids).toEqual(expect.arrayContaining([a.nextDue!.id, b.nextDue!.id, c.nextDue!.id]));
  });

  describe('exclusions', () => {
    const gone = async (t: Awaited<ReturnType<typeof scenario>>) =>
      (await t.careDue.list()).data.filter((i) => i.kind !== 'VACCINE_DUE');

    it('drops a stopped prescription', async () => {
      const t = await scenario();
      await t.stopper.stop({ id: t.p.id, version: t.p.version });
      expect(await gone(t)).toEqual([]);
    });

    it('drops an ended prescription but keeps one ending today', async () => {
      const t = await scenario();
      await t.sql('UPDATE prescriptions SET ends_on = ? WHERE record_id = ?', [
        '2026-12-04',
        t.p.id,
      ]);
      expect(await gone(t)).toEqual([]);
      await t.sql('UPDATE prescriptions SET ends_on = ? WHERE record_id = ?', [
        '2026-12-05',
        t.p.id,
      ]);
      expect(await gone(t)).toHaveLength(2);
    });

    it('drops a voided prescription', async () => {
      const t = await scenario();
      await t.sql(
        "UPDATE care_records SET status = 'VOIDED', void_reason = 'x', voided_at = '2026-12-04T00:00:00.000Z' WHERE id = ?",
        [t.p.id],
      );
      expect(await gone(t)).toEqual([]);
    });

    it('lists nothing for an as-needed prescription', async () => {
      const t = await setup();
      await t.rx({ scheduleMode: 'AS_NEEDED', dailyTimes: undefined });
      expect((await t.careDue.list()).data).toEqual([]);
    });

    it('hides an archived pet entirely', async () => {
      const t = await scenario();
      await t.sql("UPDATE pets SET archived_at = '2026-12-04T00:00:00.000Z' WHERE id = ?", [
        t.pet.id,
      ]);
      expect((await t.careDue.list()).data).toEqual([]);
    });

    it('drops a voided vaccination', async () => {
      const t = await scenario();
      await t.sql(
        "UPDATE care_records SET status = 'VOIDED', void_reason = 'x', voided_at = '2026-12-04T00:00:00.000Z' WHERE id = ?",
        [t.v1.id],
      );
      expect((await t.careDue.list()).data.map((i) => i.id)).not.toContain(t.v1.nextDue!.id);
    });

    it('drops a due item that a later vaccination closed', async () => {
      const t = await scenario();
      await t.vaccines.create({
        petId: t.pet.id,
        vaccineName: 'Booster',
        administeredOn: '2026-12-02',
        fulfillsDueItemId: t.v1.nextDue!.id,
      });
      expect((await t.careDue.list()).data.map((i) => i.id)).not.toContain(t.v1.nextDue!.id);
    });
  });

  it("decides 'today' for a dose in the prescription's own zone", async () => {
    const t = await setup();
    const p = await t.prescriptions.create({
      petId: t.pet.id,
      medicationName: 'Pinned',
      doseInstructions: '1 tablet',
      startsOn: '2026-12-04',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['01:00'],
    });
    await t.sql(
      'UPDATE prescriptions SET time_zone = ?, follows_owner_zone = 0 WHERE record_id = ?',
      ['America/Los_Angeles', p.id],
    );
    await createRemindersRepository(
      t.db,
      { ...t.deps, now: () => new Date(FIRST_PASS) },
      t.ownerId,
    ).reconcile();
    // 09:00Z on 5 Dec is today in Manila but still tomorrow (1 am, 5 Dec) in Los Angeles,
    // where it is 6 pm on 4 Dec.
    expect(await t.idOf('2026-12-05T09:00:00.000Z', p.id)).toBeDefined();
    const rows = (await t.careDue.list()).data;
    expect(rows.some((i) => i.kind === 'DOSE')).toBe(false);
    expect(rows).toEqual([
      expect.objectContaining({
        kind: 'OVERDUE_DOSES',
        count: 1,
        timeZone: 'America/Los_Angeles',
        oldestScheduledAt: '2026-12-04T09:00:00.000Z',
      }),
    ]);
  });

  describe('paging', () => {
    it('defaults to 20 rows a page', async () => {
      const t = await setup();
      for (let day = 6; day <= 26; day += 1)
        await t.vaccine(`2026-12-${String(day).padStart(2, '0')}`);
      const first = await t.careDue.list();
      expect(first.data).toHaveLength(20);
      expect(first.nextCursor).toBe(first.data[19]!.id);
      const second = await t.careDue.list({ cursor: first.nextCursor! });
      expect(second.data).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
    });

    it('pages with the last id as cursor', async () => {
      const { careDue } = await scenario();
      const all = (await careDue.list()).data;
      const first = await careDue.list({ limit: 2 });
      expect(first.data.map((i) => i.id)).toEqual(all.slice(0, 2).map((i) => i.id));
      expect(first.nextCursor).toBe(all[1]!.id);
      const second = await careDue.list({ limit: 2, cursor: first.nextCursor! });
      expect(second.data.map((i) => i.id)).toEqual(all.slice(2, 4).map((i) => i.id));
      const third = await careDue.list({ limit: 2, cursor: second.nextCursor! });
      expect(third.data.map((i) => i.id)).toEqual([all[4]!.id]);
      expect(third.nextCursor).toBeNull();
    });

    it('rejects a cursor that is no longer listed', async () => {
      const { careDue, doses, idOf, failure } = await scenario();
      const dose = (await careDue.list()).data.find((i) => i.kind === 'DOSE')!;
      await doses.log({ doseId: await idOf(D5_LATER), status: 'TAKEN' });
      const error = await failure(careDue.list({ cursor: dose.id }));
      expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(error.details).toMatchObject({ fields: { cursor: expect.any(Array) } });
    });

    it.each([0, 101])('rejects limit %i', async (limit) => {
      const { careDue, failure } = await scenario();
      const error = await failure(careDue.list({ limit }));
      expect(error.details).toMatchObject({ fields: { limit: expect.any(Array) } });
    });

    it('rejects unknown query keys', async () => {
      const { careDue, failure } = await scenario();
      const error = await failure(careDue.list({ nope: 1 } as never));
      expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    });

    it.each([{ petId: 5 }, { limit: '2' }, { cursor: 5 }])(
      'rejects a wrongly typed query %j',
      async (query) => {
        const { careDue, failure } = await scenario();
        const error = await failure(careDue.list(query as never));
        expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
        expect(error.details).toMatchObject({
          fields: { [Object.keys(query)[0]!]: expect.any(Array) },
        });
      },
    );
  });

  describe('pet filter', () => {
    it("lists only that pet's rows", async () => {
      const t = await scenario();
      const rex = await t.pets.create({ name: 'Rex', species: 'DOG' });
      await t.vaccine('2026-12-02', rex.id);
      const mine = (await t.careDue.list({ petId: rex.id })).data;
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ petName: 'Rex' });
      expect((await t.careDue.list({ petId: t.pet.id })).data).toHaveLength(5);
    });

    it('answers not found for unknown, malformed and other owners pets', async () => {
      const t = await scenario();
      const other = await addOtherOwnerPet(t.db);
      for (const petId of ['01900000-0000-7000-8000-0000000000ff', 'nope', other.petId]) {
        const error = await t.failure(t.careDue.list({ petId }));
        expect(error.code).toBe(ErrorCode.NOT_FOUND);
      }
    });

    it('returns an empty page for an archived pet', async () => {
      const t = await scenario();
      await t.sql("UPDATE pets SET archived_at = '2026-12-04T00:00:00.000Z' WHERE id = ?", [
        t.pet.id,
      ]);
      expect(await t.careDue.list({ petId: t.pet.id })).toEqual({ data: [], nextCursor: null });
    });
  });
});

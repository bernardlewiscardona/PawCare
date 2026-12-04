import { describe, expect, it } from 'vitest';
import { readEligiblePrescriptions } from '../prescriptions/eligibility';
import { createPrescriptionRepository } from '../prescriptions/prescription-repository';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput } from '../types';
import { createRemindersRepository } from './reminders-repository';

// 10:00 in Manila (UTC+8, no daylight saving), the owner's zone.
const START = new Date('2026-12-03T02:00:00Z');

interface DoseRow {
  id: string;
  prescription_id: string;
  scheduled_at_utc: string;
  schedule_version: number;
  invalidated_at: string | null;
}

async function setup(now = START) {
  const data = await openReadyTestData({ now });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const rx = (over: Partial<CreatePrescriptionInput> = {}) =>
    data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-03',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      ...over,
    });
  const pass = (iso: string) =>
    createRemindersRepository(
      data.db,
      { ...data.deps, now: () => new Date(iso) },
      data.ownerId,
    ).reconcile();
  const doses = () =>
    data.db.read((c) =>
      c.all<DoseRow>(
        `SELECT id, prescription_id, scheduled_at_utc, schedule_version, invalidated_at
           FROM dose_occurrences ORDER BY scheduled_at_utc, schedule_version`,
      ),
    );
  const valid = async () => (await doses()).filter((d) => d.invalidated_at === null);
  const instants = (rows: DoseRow[]) => rows.map((d) => d.scheduled_at_utc);
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'prescriptions', 'prescription_times'], (c) =>
      c.run(query, params),
    );
  const ownerVersion = async () => (await data.owner.get()).version;
  return {
    ...data,
    doses_repo: data.doses,
    pet,
    rx,
    pass,
    doses,
    valid,
    instants,
    sql,
    ownerVersion,
  };
}

describe('dose generation: the window', () => {
  it('creates the next 14 days of doses from now, once', async () => {
    const { rx, pass, doses, instants } = await setup();
    const p = await rx();
    await pass(START.toISOString());
    const rows = await doses();
    expect(rows).toHaveLength(28);
    expect(rows.every((d) => d.prescription_id === p.id && d.schedule_version === 1)).toBe(true);
    expect(rows.every((d) => d.invalidated_at === null)).toBe(true);
    expect(rows[0]!.scheduled_at_utc).toBe('2026-12-03T12:00:00.000Z');
    expect(rows[27]!.scheduled_at_utc).toBe('2026-12-17T00:00:00.000Z');

    await pass(START.toISOString());
    expect(instants(await doses())).toEqual(instants(rows));
  });

  it('back-fills nothing for a start date in the past', async () => {
    const { rx, pass, doses } = await setup();
    await rx({ startsOn: '2026-11-20' });
    await pass(START.toISOString());
    const rows = await doses();
    expect(rows).toHaveLength(28);
    expect(rows[0]!.scheduled_at_utc).toBe('2026-12-03T12:00:00.000Z');
  });

  it('starts on a future start date and stops after the inclusive end date', async () => {
    const later = await setup();
    await later.rx({ startsOn: '2026-12-10' });
    await later.pass(START.toISOString());
    expect((await later.doses())[0]!.scheduled_at_utc).toBe('2026-12-10T00:00:00.000Z');

    const ending = await setup();
    await ending.rx({ endsOn: '2026-12-05' });
    await ending.pass(START.toISOString());
    expect(ending.instants(await ending.doses())).toEqual([
      '2026-12-03T12:00:00.000Z',
      '2026-12-04T00:00:00.000Z',
      '2026-12-04T12:00:00.000Z',
      '2026-12-05T00:00:00.000Z',
      '2026-12-05T12:00:00.000Z',
    ]);
  });

  it('moves forward with now and never touches the earlier doses', async () => {
    const { rx, pass, doses } = await setup();
    await rx();
    await pass(START.toISOString());
    const before = await doses();
    await pass('2026-12-05T02:00:00.000Z');
    const after = await doses();
    expect(after).toHaveLength(32);
    expect(after.slice(0, 28)).toEqual(before);
    expect(after[31]!.scheduled_at_utc).toBe('2026-12-19T00:00:00.000Z');
  });

  it('after 20 days with the app closed, adds only future doses', async () => {
    const { rx, pass, doses } = await setup();
    await rx();
    await pass(START.toISOString());
    const before = await doses();
    const now = '2026-12-23T02:00:00.000Z';
    await pass(now);
    const after = await doses();
    expect(after.slice(0, 28)).toEqual(before);
    const added = after.slice(28);
    expect(added[0]!.scheduled_at_utc).toBe('2026-12-23T12:00:00.000Z');
    expect(added.every((d) => d.scheduled_at_utc > now)).toBe(true);
  });

  it('creates nothing for As needed or Manual', async () => {
    const { rx, pass, doses } = await setup();
    await rx({ scheduleMode: 'AS_NEEDED', dailyTimes: undefined });
    await rx({ scheduleMode: 'MANUAL', dailyTimes: undefined });
    await pass(START.toISOString());
    expect(await doses()).toEqual([]);
  });

  it('creates nothing for an ended prescription or one starting beyond the window', async () => {
    const { rx, pass, doses } = await setup();
    await rx({ startsOn: '2026-11-25', endsOn: '2026-12-01' });
    await rx({ startsOn: '2027-01-10' });
    await pass(START.toISOString());
    expect(await doses()).toEqual([]);
  });

  it('never creates a dose at the current instant', async () => {
    const at = '2026-12-03T12:00:00.000Z'; // 20:00 in Manila
    const { rx, pass, doses } = await setup(new Date(at));
    await rx();
    await pass(at);
    const rows = await doses();
    expect(rows[0]!.scheduled_at_utc).toBe('2026-12-04T00:00:00.000Z');
  });

  it('keeps two prescriptions with the same times apart', async () => {
    const { rx, pass, doses } = await setup();
    const a = await rx();
    const b = await rx();
    await pass(START.toISOString());
    const rows = await doses();
    expect(rows).toHaveLength(56);
    expect(rows.filter((d) => d.prescription_id === a.id)).toHaveLength(28);
    expect(rows.filter((d) => d.prescription_id === b.id)).toHaveLength(28);
  });

  it("judges dates in the prescription's zone, not UTC", async () => {
    const { rx, pass, doses, instants } = await setup();
    await rx({ startsOn: '2026-12-04', endsOn: '2026-12-05', dailyTimes: ['00:15'] });
    await pass(START.toISOString());
    expect(instants(await doses())).toEqual([
      '2026-12-03T16:15:00.000Z',
      '2026-12-04T16:15:00.000Z',
    ]);
  });
});

describe('dose generation: zones', () => {
  it('rebuilds future doses in the new zone after a zone change', async () => {
    const { rx, pass, doses, owner, ownerVersion } = await setup();
    await rx();
    await pass(START.toISOString());
    await owner.update({ version: await ownerVersion(), timeZone: 'America/Los_Angeles' });
    const now = '2026-12-04T02:00:00.000Z';
    await pass(now);

    const rows = await doses();
    const v1 = rows.filter((d) => d.schedule_version === 1);
    const v2 = rows.filter((d) => d.schedule_version === 2);
    expect(v1.filter((d) => d.invalidated_at === null).map((d) => d.scheduled_at_utc)).toEqual([
      '2026-12-03T12:00:00.000Z',
      '2026-12-04T00:00:00.000Z',
    ]);
    expect(v1.filter((d) => d.invalidated_at !== null)).toHaveLength(26);
    expect(v1.every((d) => d.invalidated_at === null || d.scheduled_at_utc > now)).toBe(true);
    expect(v2).toHaveLength(28);
    expect(v2.every((d) => d.invalidated_at === null && d.scheduled_at_utc > now)).toBe(true);
    expect(v2[0]!.scheduled_at_utc).toBe('2026-12-04T04:00:00.000Z'); // 20:00 in Los Angeles
    expect(v2[27]!.scheduled_at_utc).toBe('2026-12-17T16:00:00.000Z');
  });

  it('keeps a logged dose through a zone change and adds no second dose at its instant', async () => {
    const { rx, pass, doses, owner, ownerVersion, doses_repo } = await setup();
    await rx();
    await pass(START.toISOString());
    const first = (await doses())[0]!;
    await doses_repo.log({ doseId: first.id, status: 'TAKEN' });
    // Same UTC offset, so the new version wants the same instants; the version still moves.
    await owner.update({ version: await ownerVersion(), timeZone: 'Asia/Singapore' });
    await pass(START.toISOString());

    const rows = await doses();
    const logged = rows.find((d) => d.id === first.id)!;
    expect(logged).toMatchObject({ invalidated_at: null, schedule_version: 1 });
    const atInstant = rows.filter(
      (d) => d.scheduled_at_utc === first.scheduled_at_utc && d.invalidated_at === null,
    );
    expect(atInstant.map((d) => d.id)).toEqual([first.id]);
    // An unlogged future dose is still replaced by the new version.
    const next = rows.filter((d) => d.scheduled_at_utc === '2026-12-04T00:00:00.000Z');
    expect(next.find((d) => d.schedule_version === 1)!.invalidated_at).not.toBeNull();
    expect(next.find((d) => d.schedule_version === 2)!.invalidated_at).toBeNull();
  });

  it('leaves a pinned prescription in its own zone', async () => {
    const { rx, pass, doses, sql, owner, ownerVersion } = await setup();
    const p = await rx();
    await sql('UPDATE prescriptions SET follows_owner_zone = 0 WHERE record_id = ?', [p.id]);
    await pass(START.toISOString());
    await owner.update({ version: await ownerVersion(), timeZone: 'America/Los_Angeles' });
    await pass('2026-12-04T02:00:00.000Z');
    const rows = await doses();
    expect(rows.every((d) => d.schedule_version === 1 && d.invalidated_at === null)).toBe(true);
    expect(rows).toHaveLength(30);
  });

  it("uses the prescription's zone when it differs from the owner's", async () => {
    const { rx, pass, doses, sql } = await setup();
    const p = await rx();
    await sql(
      `UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'Europe/London'
        WHERE record_id = ?`,
      [p.id],
    );
    await pass(START.toISOString());
    expect((await doses())[0]!.scheduled_at_utc).toBe('2026-12-03T08:00:00.000Z');
  });

  it('makes one dose for times in a spring-forward gap, and one for a repeated time', async () => {
    const spring = await setup();
    const a = await spring.rx({ dailyTimes: ['02:00', '02:30', '03:00'] });
    await spring.sql(
      `UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'America/New_York'
        WHERE record_id = ?`,
      [a.id],
    );
    await spring.pass('2027-03-10T12:00:00.000Z');
    const onMarch14 = (await spring.doses()).filter(
      (d) =>
        d.scheduled_at_utc >= '2027-03-14T05:00:00.000Z' &&
        d.scheduled_at_utc < '2027-03-15T04:00:00.000Z',
    );
    expect(spring.instants(onMarch14)).toEqual(['2027-03-14T07:00:00.000Z']);

    const fall = await setup();
    const b = await fall.rx({ dailyTimes: ['01:30'] });
    await fall.sql(
      `UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'America/New_York'
        WHERE record_id = ?`,
      [b.id],
    );
    await fall.pass('2027-11-03T12:00:00.000Z');
    const onNovember7 = (await fall.doses()).filter(
      (d) =>
        d.scheduled_at_utc >= '2027-11-07T04:00:00.000Z' &&
        d.scheduled_at_utc < '2027-11-08T05:00:00.000Z',
    );
    expect(fall.instants(onNovember7)).toEqual(['2027-11-07T05:30:00.000Z']);
  });
});

describe('dose generation: eligibility', () => {
  it('invalidates future doses of a voided prescription and keeps the past', async () => {
    const { rx, pass, doses, sql } = await setup();
    const p = await rx();
    await pass(START.toISOString());
    await sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Entered twice', voided_at = ?
        WHERE id = ?`,
      ['2026-12-03T03:00:00.000Z', p.id],
    );
    await pass('2026-12-04T02:00:00.000Z');
    const rows = await doses();
    expect(rows).toHaveLength(28);
    expect(rows.filter((d) => d.invalidated_at === null).map((d) => d.scheduled_at_utc)).toEqual([
      '2026-12-03T12:00:00.000Z',
      '2026-12-04T00:00:00.000Z',
    ]);
  });

  it('brings the same future doses back when an archived pet is restored', async () => {
    const { rx, pass, doses, sql, pet } = await setup();
    await rx();
    await pass(START.toISOString());
    const original = await doses();
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-12-03T03:00:00.000Z', pet.id]);
    await pass('2026-12-04T02:00:00.000Z');
    expect((await doses()).filter((d) => d.invalidated_at === null)).toHaveLength(2);

    await sql('UPDATE pets SET archived_at = NULL WHERE id = ?', [pet.id]);
    const now = '2026-12-05T02:00:00.000Z';
    await pass(now);
    const rows = await doses();
    expect(rows).toHaveLength(32);
    const byId = new Map(rows.map((d) => [d.id, d]));
    for (const d of original) {
      const again = byId.get(d.id)!;
      if (d.scheduled_at_utc < '2026-12-04T02:00:00.000Z') expect(again.invalidated_at).toBeNull();
      else if (d.scheduled_at_utc <= now) expect(again.invalidated_at).not.toBeNull();
      else expect(again.invalidated_at).toBeNull();
    }
  });

  it('re-validates a removed time that is put back in the same version', async () => {
    const { rx, pass, doses, sql, ownerId, deps } = await setup();
    const p = await rx();
    await pass(START.toISOString());
    await sql(
      `DELETE FROM prescription_times WHERE prescription_id = ? AND local_time = '20:00:00'`,
      [p.id],
    );
    await pass('2026-12-03T03:00:00.000Z');
    expect((await doses()).filter((d) => d.invalidated_at !== null)).toHaveLength(14);

    await sql(
      `INSERT INTO prescription_times (id, owner_id, prescription_id, local_time)
       VALUES (?, ?, ?, '20:00:00')`,
      [deps.newId(), ownerId, p.id],
    );
    await pass('2026-12-03T04:00:00.000Z');
    const rows = await doses();
    expect(rows).toHaveLength(28);
    expect(rows.every((d) => d.invalidated_at === null && d.schedule_version === 1)).toBe(true);
  });

  it("only reads and generates this owner's prescriptions", async () => {
    const { rx, pass, doses, db, deps, ownerId } = await setup();
    const mine = await rx();
    const other = await addOtherOwnerPet(db);
    const theirs = await createPrescriptionRepository(db, deps, other.ownerId).create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: 'As directed',
      startsOn: '2026-12-03',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['09:00'],
    });
    expect(await db.read((c) => readEligiblePrescriptions(c, ownerId))).toEqual([
      {
        id: mine.id,
        timeZone: 'Asia/Manila',
        scheduleVersion: 1,
        startsOn: '2026-12-03',
        endsOn: null,
        dailyTimes: ['08:00', '20:00'],
      },
    ]);
    await pass(START.toISOString());
    expect((await doses()).some((d) => d.prescription_id === theirs.id)).toBe(false);
  });
});

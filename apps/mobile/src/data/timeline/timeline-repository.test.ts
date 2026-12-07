import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput, TimelineEntry, TimelineQuery } from '../types';
import { createTimelineRepository, type TimelineRepository } from './timeline-repository';

// 10:00 on 7 Dec in Manila (the owner's zone); 18:00 on 6 Dec in Los Angeles.
const NOW = '2026-12-07T02:00:00.000Z';
// 00:00 on 7 Dec in Los Angeles.
const LA_MIDNIGHT = '2026-12-07T08:00:00.000Z';

async function setup() {
  const data = await openReadyTestData({ now: new Date(NOW) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const addMedical = (title: string, occurrenceDate: string, petId = pet.id) =>
    data.medical.create({ petId, eventType: 'VISIT', title, occurrenceDate });
  const vaccine = (vaccineName: string, administeredOn: string, petId = pet.id) =>
    data.vaccines.create({ petId, vaccineName, administeredOn, nextDueOn: '2027-11-25' });
  const rx = (
    medicationName: string,
    startsOn: string,
    over: Partial<CreatePrescriptionInput> = {},
  ) =>
    data.prescriptions.create({
      petId: pet.id,
      medicationName,
      doseInstructions: '1 tablet with food',
      startsOn,
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00'],
      ...over,
    });
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'prescriptions'], (c) => c.run(query, params));
  const voidRecord = (id: string) =>
    sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Wrong pet', voided_at = ?
       WHERE id = ?`,
      [NOW, id],
    );
  const at = (iso: string): TimelineRepository =>
    createTimelineRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);
  const timeline = at(NOW);
  const list = (query: Partial<TimelineQuery> = {}) => timeline.list({ petId: pet.id, ...query });
  const titles = async (query: Partial<TimelineQuery> = {}) =>
    (await list(query)).data.map((e) => e.title);
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DataError);
    return error as DataError;
  };
  /** Every entry, walking the pages with `limit`. */
  const walk = async (limit: number, query: Partial<TimelineQuery> = {}) => {
    const all: TimelineEntry[] = [];
    let cursor: string | undefined;
    // Capped, so a cursor that never advances fails instead of looping.
    for (let pages = 0; pages < 50; pages += 1) {
      const page = await list({ ...query, limit, cursor });
      expect(page.data.length).toBeLessThanOrEqual(limit);
      all.push(...page.data);
      if (page.nextCursor === null) return all;
      cursor = page.nextCursor;
    }
    throw new Error('the pages never ended');
  };
  return {
    ...data,
    pet,
    addMedical,
    vaccine,
    rx,
    sql,
    voidRecord,
    at,
    timeline,
    list,
    titles,
    failure,
    walk,
  };
}

/** One record of each kind: a check-up, a vaccine and a started prescription. */
async function scenario() {
  const t = await setup();
  const checkUp = await t.addMedical('Annual check', '2026-11-20');
  const rabies = await t.vaccine('Rabies', '2026-11-25');
  const apoquel = await t.rx('Apoquel', '2026-12-01');
  return { ...t, checkUp, rabies, apoquel };
}

describe('timeline.list', () => {
  describe('each record appears once (AC1)', () => {
    it('lists medical events, vaccines and started prescriptions, newest first', async () => {
      const t = await scenario();
      const page = await t.list();
      expect(page.nextCursor).toBeNull();
      expect(page.data.map((e) => [e.kind, e.id, e.petId, e.date, e.title])).toEqual([
        ['PRESCRIPTION', t.apoquel.id, t.pet.id, '2026-12-01', 'Apoquel'],
        ['VACCINE', t.rabies.id, t.pet.id, '2026-11-25', 'Rabies'],
        ['MEDICAL', t.checkUp.id, t.pet.id, '2026-11-20', 'Annual check'],
      ]);
    });

    it('carries exactly the record each kind’s get returns', async () => {
      const t = await scenario();
      const [rx, vaccine, medical] = (await t.list()).data;
      expect(rx.record).toEqual(await t.prescriptions.get(t.apoquel.id));
      expect(vaccine.record).toEqual(await t.vaccines.get(t.rabies.id));
      expect(medical.record).toEqual(await t.medical.get(t.checkUp.id));
    });
  });

  describe('filters (AC2)', () => {
    it.each([
      ['MEDICAL', ['Annual check']],
      ['VACCINE', ['Rabies']],
      ['PRESCRIPTION', ['Apoquel']],
    ] as const)('kind %s lists only that kind', async (kind, expected) => {
      const t = await scenario();
      expect(await t.titles({ kind })).toEqual(expected);
    });

    it('applies an inclusive date range', async () => {
      const t = await scenario();
      expect(await t.titles({ from: '2026-11-25' })).toEqual(['Apoquel', 'Rabies']);
      expect(await t.titles({ to: '2026-11-25' })).toEqual(['Rabies', 'Annual check']);
      expect(await t.titles({ from: '2026-11-25', to: '2026-11-25' })).toEqual(['Rabies']);
      expect(await t.titles({ from: '2026-11-21', to: '2026-11-30', kind: 'VACCINE' })).toEqual([
        'Rabies',
      ]);
    });

    it('returns an empty page when nothing matches', async () => {
      const t = await scenario();
      expect(await t.list({ from: '2027-01-01' })).toEqual({ data: [], nextCursor: null });
    });

    it('returns an empty page for a pet with no history', async () => {
      const t = await setup();
      expect(await t.list()).toEqual({ data: [], nextCursor: null });
    });

    it('lists only the selected pet', async () => {
      const t = await scenario();
      const other = await t.pets.create({ name: 'Biscuit', species: 'DOG' });
      await t.addMedical('Biscuit check', '2026-11-22', other.id);
      await t.vaccine('Biscuit rabies', '2026-11-23', other.id);
      expect(await t.titles()).toEqual(['Apoquel', 'Rabies', 'Annual check']);
      expect(
        await t.timeline.list({ petId: other.id }).then((p) => p.data.map((e) => e.title)),
      ).toEqual(['Biscuit rabies', 'Biscuit check']);
    });
  });

  describe('changed and voided records (AC3)', () => {
    it('hides a voided record unless asked, then shows it once as voided', async () => {
      const t = await scenario();
      await t.voidRecord(t.rabies.id);
      expect(await t.titles()).toEqual(['Apoquel', 'Annual check']);
      const shown = await t.list({ includeVoided: true });
      expect(shown.data.map((e) => e.title)).toEqual(['Apoquel', 'Rabies', 'Annual check']);
      expect(shown.data[1].record).toMatchObject({ status: 'VOIDED', voidReason: 'Wrong pet' });
    });

    it('keeps one entry at the start date when a prescription is stopped', async () => {
      const t = await scenario();
      await t.prescriptions.stop({ id: t.apoquel.id, version: t.apoquel.version });
      const entries = (await t.list({ kind: 'PRESCRIPTION' })).data;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ date: '2026-12-01', record: { lifecycle: 'STOPPED' } });
    });

    it('shows an ended prescription as Ended', async () => {
      const t = await setup();
      await t.rx('Cefa', '2026-11-28', { endsOn: '2026-12-03' });
      const [entry] = (await t.list()).data;
      expect(entry).toMatchObject({ title: 'Cefa', record: { lifecycle: 'ENDED' } });
    });
  });

  describe('prescriptions that have not started', () => {
    it('lists a prescription from its start date only', async () => {
      const t = await setup();
      await t.rx('Tomorrow', '2026-12-08');
      await t.rx('Today', '2026-12-07');
      expect(await t.titles()).toEqual(['Today']);
      expect(await t.titles({ to: '2026-12-31' })).toEqual(['Today']);
    });

    it('keeps an unstarted voided prescription hidden with includeVoided', async () => {
      const t = await setup();
      const later = await t.rx('Tomorrow', '2026-12-08');
      await t.voidRecord(later.id);
      expect(await t.titles({ includeVoided: true })).toEqual([]);
    });

    it('uses the prescription’s own zone for today', async () => {
      const t = await setup();
      await t.rx('Manila', '2026-12-07');
      const la = await t.rx('Los Angeles', '2026-12-07');
      await t.sql(
        `UPDATE prescriptions SET time_zone = 'America/Los_Angeles', follows_owner_zone = 0
         WHERE record_id = ?`,
        [la.id],
      );
      expect(await t.titles()).toEqual(['Manila']);
      const later = await t.at(LA_MIDNIGHT).list({ petId: t.pet.id });
      expect(later.data.map((e) => e.title).sort()).toEqual(['Los Angeles', 'Manila']);
      for (const entry of later.data) expect(entry.record).toMatchObject({ lifecycle: 'ACTIVE' });
    });
  });

  describe('order and paging', () => {
    it('orders same-day records of every kind by id, newest first', async () => {
      const t = await setup();
      const ids = [
        (await t.addMedical('Same-day check', '2026-12-02')).id,
        (await t.vaccine('Same-day vaccine', '2026-12-02')).id,
        (await t.rx('Same-day rx', '2026-12-02')).id,
      ];
      const listed = (await t.list()).data.map((e) => e.id);
      expect(listed).toEqual([...ids].sort().reverse());
    });

    it('walks every entry exactly once with limit 1', async () => {
      const t = await scenario();
      await t.addMedical('Same-day check', '2026-11-25');
      await t.rx('Same-day rx', '2026-11-25');
      const walked = await t.walk(1);
      const all = (await t.list({ limit: 100 })).data;
      expect(walked.map((e) => e.id)).toEqual(all.map((e) => e.id));
      expect(new Set(walked.map((e) => e.id)).size).toBe(5);
    });

    it('pages 20 by default and up to 100', async () => {
      const t = await setup();
      for (let day = 1; day <= 21; day += 1) {
        await t.addMedical(`Check ${day}`, `2026-11-${String(day).padStart(2, '0')}`);
      }
      const first = await t.list();
      expect(first.data).toHaveLength(20);
      expect(first.nextCursor).toBe(first.data[19].id);
      const rest = await t.list({ cursor: first.nextCursor! });
      expect(rest.data.map((e) => e.title)).toEqual(['Check 1']);
      expect(rest.nextCursor).toBeNull();
      expect((await t.list({ limit: 100 })).data).toHaveLength(21);
    });

    it('does not shift later pages when a newer record is added', async () => {
      const t = await scenario();
      const first = await t.list({ limit: 1 });
      expect(first.data[0].title).toBe('Apoquel');
      await t.addMedical('New check', '2026-12-05');
      const second = await t.list({ limit: 1, cursor: first.nextCursor! });
      expect(second.data.map((e) => e.title)).toEqual(['Rabies']);
    });

    it('continues after a voided cursor when voided records are hidden again', async () => {
      const t = await scenario();
      await t.voidRecord(t.rabies.id);
      const withVoided = await t.list({ includeVoided: true, limit: 2 });
      expect(withVoided.data.map((e) => e.title)).toEqual(['Apoquel', 'Rabies']);
      const next = await t.list({ cursor: withVoided.nextCursor! });
      expect(next.data.map((e) => e.title)).toEqual(['Annual check']);
    });

    it('rejects a cursor naming another pet’s record or nothing', async () => {
      const t = await scenario();
      const other = await t.pets.create({ name: 'Biscuit', species: 'DOG' });
      const theirs = await t.addMedical('Biscuit check', '2026-11-22', other.id);
      for (const cursor of [theirs.id, '01900000-0000-7000-8000-0000000000ff']) {
        const error = await t.failure(t.list({ cursor }));
        expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
        expect(error.details).toMatchObject({ fields: { cursor: expect.any(Array) } });
      }
    });
  });

  describe('pets', () => {
    it('reads an archived pet’s history', async () => {
      const t = await scenario();
      await t.sql("UPDATE pets SET archived_at = '2026-12-06T00:00:00.000Z' WHERE id = ?", [
        t.pet.id,
      ]);
      expect(await t.titles()).toEqual(['Apoquel', 'Rabies', 'Annual check']);
    });

    it('answers another owner’s, an unknown or a malformed pet as not found', async () => {
      const t = await scenario();
      const other = await addOtherOwnerPet(t.db);
      for (const petId of [other.petId, '01900000-0000-7000-8000-0000000000fe', 'x']) {
        const error = await t.failure(t.timeline.list({ petId }));
        expect(error.code).toBe(ErrorCode.NOT_FOUND);
      }
    });

    it('answers an unknown pet as not found before an unknown cursor', async () => {
      const t = await scenario();
      const error = await t.failure(
        t.timeline.list({
          petId: '01900000-0000-7000-8000-0000000000fe',
          cursor: '01900000-0000-7000-8000-0000000000ff',
        }),
      );
      expect(error.code).toBe(ErrorCode.NOT_FOUND);
    });

    it('reports query errors before looking up the pet', async () => {
      const t = await scenario();
      const error = await t.failure(t.timeline.list({ petId: 'x', kind: 'X' as never }));
      expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    });
  });
});

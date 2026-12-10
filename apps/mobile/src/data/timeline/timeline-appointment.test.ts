import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { createAppointmentRepository } from '../appointments/appointment-repository';
import { seedAppointment } from '../appointments/appointment-test-setup';
import { DataError } from '../errors';
import type { SqlValue } from '../sql';
import { openReadyTestData } from '../testing/test-data';
import type { AppointmentStatus, TimelineEntry, TimelineQuery } from '../types';
import { createTimelineRepository, type TimelineRepository } from './timeline-repository';

// 10:00 on 7 Dec in Manila (the owner's zone).
const NOW = '2026-12-07T02:00:00.000Z';
// 08:00 on 13 Dec in Manila, after the rescheduled visit.
const LATER = '2026-12-13T00:00:00.000Z';

async function setup() {
  const data = await openReadyTestData({ now: new Date(NOW) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const visit = (
    title: string,
    startsAt: string,
    over: { status?: AppointmentStatus; timeZone?: string; petId?: string } = {},
  ) =>
    seedAppointment(data.db, data.ownerId, {
      petId: over.petId ?? pet.id,
      title,
      startsAt,
      timeZone: over.timeZone ?? 'Asia/Manila',
      status: over.status ?? 'COMPLETED',
    });
  const addMedical = (title: string, occurrenceDate: string, appointmentId?: string) =>
    data.medical.create({
      petId: pet.id,
      eventType: 'DIAGNOSIS',
      title,
      occurrenceDate,
      ...(appointmentId === undefined ? {} : { appointmentId }),
    });
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'appointments'], (c) => c.run(query, params));
  const at = (iso: string): TimelineRepository =>
    createTimelineRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);
  const list = (query: Partial<TimelineQuery> = {}) => at(NOW).list({ petId: pet.id, ...query });
  const titles = async (query: Partial<TimelineQuery> = {}) =>
    (await list(query)).data.map((e) => e.title);
  /** Every entry, walking the pages with `limit`. */
  const walk = async (limit: number) => {
    const all: TimelineEntry[] = [];
    let cursor: string | undefined;
    // Capped, so a cursor that never advances fails instead of looping.
    for (let pages = 0; pages < 50; pages += 1) {
      const page = await list({ limit, cursor });
      expect(page.data.length).toBeLessThanOrEqual(limit);
      all.push(...page.data);
      if (page.nextCursor === null) return all;
      cursor = page.nextCursor;
    }
    throw new Error('the pages never ended');
  };
  return { ...data, pet, visit, addMedical, sql, at, list, titles, walk };
}

/**
 * Two visits and two date-only notes on 5 Dec, one note on 6 Dec. The notes are entered after
 * the visits, so their IDs are newer: ordering by date and ID alone would put them first.
 */
async function sameDay() {
  const t = await setup();
  const morning = await t.visit('Morning visit', '2026-12-05T01:00:00.000Z'); // 09:00 Manila
  const afternoon = await t.visit('Afternoon visit', '2026-12-05T07:00:00.000Z'); // 15:00
  await new Promise((resolve) => setTimeout(resolve, 2));
  await t.addMedical('Note A', '2026-12-05');
  await t.addMedical('Note B', '2026-12-05');
  await t.addMedical('Later day', '2026-12-06');
  return { ...t, morning, afternoon };
}

const ORDER = ['Later day', 'Afternoon visit', 'Morning visit', 'Note B', 'Note A'];

describe('timeline.list — Completed visits (MR-03-AP)', () => {
  it('lists a Completed visit once with the visit as its record', async () => {
    const t = await setup();
    const id = await t.visit('Dental check', '2026-12-05T01:00:00.000Z');

    expect((await t.list()).data).toEqual([
      {
        kind: 'APPOINTMENT',
        id,
        petId: t.pet.id,
        date: '2026-12-05',
        title: 'Dental check',
        record: await t.appointments.get(id),
      },
    ]);
  });

  it('leaves out Planned, Missed and Canceled visits, also with includeVoided', async () => {
    const t = await setup();
    await t.visit('Planned, started', '2026-12-05T01:00:00.000Z', { status: 'PLANNED' });
    await t.visit('Planned, ahead', '2026-12-20T01:00:00.000Z', { status: 'PLANNED' });
    await t.visit('Missed', '2026-12-04T01:00:00.000Z', { status: 'MISSED' });
    await t.visit('Canceled', '2026-12-03T01:00:00.000Z', { status: 'CANCELED' });

    expect(await t.titles()).toEqual([]);
    expect(await t.titles({ includeVoided: true })).toEqual([]);
  });

  it('keeps a linked medical event as its own entry', async () => {
    const t = await setup();
    const id = await t.visit('Dental check', '2026-12-05T01:00:00.000Z');
    const note = await t.addMedical('Gingivitis', '2026-12-05', id);

    const { data } = await t.list();
    expect(data.filter((e) => e.kind === 'APPOINTMENT').map((e) => e.id)).toEqual([id]);
    const medical = data.filter((e) => e.kind === 'MEDICAL');
    expect(medical).toHaveLength(1);
    expect(medical[0].kind === 'MEDICAL' && medical[0].record.appointmentId).toBe(id);

    await t.medical.void({ id: note.id, version: note.version, reason: 'Wrong visit' });
    expect(await t.titles()).toEqual(['Dental check']);
  });

  it('filters by kind', async () => {
    const t = await setup();
    await t.visit('Dental check', '2026-12-05T01:00:00.000Z');
    await t.addMedical('Limping', '2026-12-04');
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-12-03',
      nextDueOn: '2027-12-03',
    });

    expect(await t.titles({ kind: 'APPOINTMENT' })).toEqual(['Dental check']);
    expect(await t.titles({ kind: 'MEDICAL' })).toEqual(['Limping']);
    expect(await t.titles({ kind: 'VACCINE' })).toEqual(['Rabies']);
    expect(await t.titles({ kind: 'PRESCRIPTION' })).toEqual([]);
  });

  it("uses the visit's local date for the range", async () => {
    const t = await setup();
    // 20:00 on 4 Dec in Los Angeles; already 5 Dec in UTC.
    await t.visit('Evening visit', '2026-12-05T04:00:00.000Z', {
      timeZone: 'America/Los_Angeles',
    });

    expect((await t.list()).data[0].date).toBe('2026-12-04');
    expect(await t.titles({ to: '2026-12-04' })).toEqual(['Evening visit']);
    expect(await t.titles({ from: '2026-12-05' })).toEqual([]);
  });

  it('uses the rescheduled date', async () => {
    const t = await setup();
    const created = await t.appointments.create({
      petId: t.pet.id,
      title: 'Dental check',
      providerName: 'Harbor Vet',
      startDate: '2026-12-10',
      startTime: '09:00',
      timeZone: 'Asia/Manila',
      durationMinutes: 30,
    });
    const moved = await t.appointments.update({
      id: created.id,
      version: created.version,
      startDate: '2026-12-12',
    });
    await createAppointmentRepository(
      t.db,
      { ...t.deps, now: () => new Date(LATER) },
      t.ownerId,
    ).recordOutcome({ id: moved.id, version: moved.version, outcome: 'COMPLETED' });

    const { data } = await t.at(LATER).list({ petId: t.pet.id });
    expect(data.map((e) => [e.title, e.date])).toEqual([['Dental check', '2026-12-12']]);
  });

  it("lists only this pet's visits, archived pet included", async () => {
    const t = await setup();
    const other = await t.pets.create({ name: 'Bao', species: 'DOG' });
    await t.visit('Bao’s check', '2026-12-05T01:00:00.000Z', { petId: other.id });
    await t.visit('Mochi’s check', '2026-12-04T01:00:00.000Z');

    expect(await t.titles()).toEqual(['Mochi’s check']);

    await t.sql("UPDATE pets SET archived_at = '2026-12-06T00:00:00.000Z' WHERE id = ?", [
      t.pet.id,
    ]);
    expect(await t.titles()).toEqual(['Mochi’s check']);
  });

  it('writes nothing', async () => {
    const t = await setup();
    await t.visit('Dental check', '2026-12-05T01:00:00.000Z');
    const count = () =>
      t.db.read((c) => c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'));
    const before = await count();

    await t.list();
    expect(await count()).toEqual(before);
  });
});

describe('timeline.list — order and paging with visits (MR-03-AP)', () => {
  it('orders visits before date-only entries of their date, latest start first', async () => {
    const t = await sameDay();
    expect(await t.titles()).toEqual(ORDER);
  });

  it('orders visits in different zones by their real start', async () => {
    const t = await setup();
    // Entered LA first, so ID order alone would put Manila first.
    await t.visit('LA 08:00', '2026-12-05T16:00:00.000Z', { timeZone: 'America/Los_Angeles' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await t.visit('Manila 09:00', '2026-12-05T01:00:00.000Z', { timeZone: 'Asia/Manila' });

    expect((await t.list()).data.map((e) => e.date)).toEqual(['2026-12-05', '2026-12-05']);
    expect(await t.titles({ kind: 'APPOINTMENT' })).toEqual(['LA 08:00', 'Manila 09:00']);
  });

  it('walks every page once, in order', async () => {
    const t = await sameDay();
    expect((await t.walk(1)).map((e) => e.title)).toEqual(ORDER);
    expect((await t.walk(2)).map((e) => e.title)).toEqual(ORDER);
  });

  it('accepts any visit of this pet as a cursor', async () => {
    const t = await sameDay();
    // 12:00 in Manila: between the two visits.
    const missed = await t.visit('Missed visit', '2026-12-05T04:00:00.000Z', { status: 'MISSED' });

    expect(await t.titles({ cursor: missed })).toEqual(['Morning visit', 'Note B', 'Note A']);
    expect(await t.titles({ kind: 'MEDICAL', cursor: t.afternoon })).toEqual(['Note B', 'Note A']);
  });

  it("a visit completed after page 1 doesn't shift page 2", async () => {
    const t = await sameDay();
    // 18:00 on 6 Dec in Manila, still Planned.
    const late = await t.visit('Late visit', '2026-12-06T10:00:00.000Z', { status: 'PLANNED' });

    const first = await t.list({ limit: 2 });
    expect(first.data.map((e) => e.title)).toEqual(['Later day', 'Afternoon visit']);

    await t.sql(
      `UPDATE appointments SET status = 'COMPLETED', outcome_recorded_at = ?, outcome_actor_id = ?
       WHERE record_id = ?`,
      [NOW, t.ownerId, late],
    );
    const second = await t.list({ limit: 2, cursor: first.nextCursor! });
    expect(second.data.map((e) => e.title)).toEqual(['Morning visit', 'Note B']);
  });

  it("refuses another pet's visit as a cursor", async () => {
    const t = await setup();
    const other = await t.pets.create({ name: 'Bao', species: 'DOG' });
    const theirs = await t.visit('Bao’s check', '2026-12-05T01:00:00.000Z', { petId: other.id });

    const error = await t.list({ cursor: theirs }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DataError);
    expect((error as DataError).code).toBe(ErrorCode.VALIDATION_FAILED);
    expect((error as DataError).details).toMatchObject({ fields: { cursor: expect.any(Array) } });
  });
});

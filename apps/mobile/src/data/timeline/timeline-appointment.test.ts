import { describe, expect, it } from 'vitest';
import { createAppointmentRepository } from '../appointments/appointment-repository';
import { seedAppointment } from '../appointments/appointment-test-setup';
import type { SqlValue } from '../sql';
import { openReadyTestData } from '../testing/test-data';
import type { AppointmentStatus, TimelineQuery } from '../types';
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
  return { ...data, pet, visit, addMedical, sql, at, list, titles };
}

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

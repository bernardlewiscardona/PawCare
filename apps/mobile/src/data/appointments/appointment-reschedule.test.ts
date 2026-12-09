import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { appointmentKey } from '../reminders/appointment-source';
import { createRemindersRepository } from '../reminders/reminders-repository';
import { openReadyTestData } from '../testing/test-data';
import type { CreateAppointmentInput } from '../types';
import { seedAppointment } from './appointment-test-setup';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

const fieldsOf = (e: DataError) => (e.details as { fields: Record<string, string[]> }).fields;
const NOW = new Date('2026-12-09T12:00:00Z');
const PAST_DATE = ['Choose today or a later date.'];

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const valid: CreateAppointmentInput = {
    petId: pet.id,
    title: 'Annual checkup',
    providerName: 'Harbor Vet',
    startDate: '2027-07-15',
    startTime: '09:00',
    timeZone: 'America/New_York',
    durationMinutes: 45,
  };
  /** A Planned visit that started yesterday (Needs Update), 30 minutes long, in UTC. */
  const seedPast = () =>
    seedAppointment(data.db, data.ownerId, {
      petId: pet.id,
      startsAt: '2026-12-08T15:00:00.000Z',
    });
  const scheduleVersion = (id: string) =>
    data.db.read(
      async (c) =>
        (await c.get<{ v: number }>(
          'SELECT schedule_version AS v FROM appointments WHERE record_id = ?',
          [id],
        ))!.v,
    );
  const updateLogs = (id: string) =>
    data.db.read((c) =>
      c.all<{ fields: string }>(
        "SELECT fields FROM change_log WHERE action = 'appointment.updated' AND entity_id = ?",
        [id],
      ),
    );
  return { ...data, pet, valid, seedPast, scheduleVersion, updateLogs };
}

describe('appointments: reschedule', () => {
  it('moves a visit to a new future time and keeps its ID', async () => {
    const { appointments, valid, scheduleVersion, updateLogs } = await setup();
    const future = await appointments.create(valid);
    const moved = await appointments.update({ id: future.id, version: 1, startTime: '10:30' });
    expect(moved).toMatchObject({
      id: future.id,
      startsAt: '2027-07-15T14:30:00.000Z',
      endsAt: '2027-07-15T15:15:00.000Z',
      localStartTime: '10:30',
      version: 2,
    });
    expect(await updateLogs(future.id)).toEqual([{ fields: '["startsAt","endsAt"]' }]);
    expect(await scheduleVersion(future.id)).toBe(2);
  });

  it("moves the date and the record's occurrence date", async () => {
    const { appointments, db, valid } = await setup();
    const future = await appointments.create(valid);
    const moved = await appointments.update({
      id: future.id,
      version: 1,
      startDate: '2027-07-20',
    });
    expect(moved.localStartDate).toBe('2027-07-20');
    const parent = await db.read((c) =>
      c.get<{ occurrence_date: string }>('SELECT occurrence_date FROM care_records WHERE id = ?', [
        future.id,
      ]),
    );
    expect(parent?.occurrence_date).toBe('2027-07-20');
  });

  it('moves a Needs Update visit back to Upcoming', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const moved = await appointments.update({
      id,
      version: 1,
      startDate: '2026-12-10',
      startTime: '09:00',
    });
    expect(moved.startsAt).toBe('2026-12-10T09:00:00.000Z');
    const upcoming = await appointments.list({ view: 'UPCOMING' });
    const needsUpdate = await appointments.list({ view: 'NEEDS_UPDATE' });
    expect(upcoming.data.map((a) => a.id)).toContain(id);
    expect(needsUpdate.data.map((a) => a.id)).not.toContain(id);
  });

  it('refuses a moved start in the past', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const pastDate = await rejection(
      appointments.update({ id: future.id, version: 1, startDate: '2026-12-08' }),
    );
    expect(pastDate.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(pastDate)).toEqual({ startDate: PAST_DATE });

    // 07:00 in New York now: 06:00 today has passed.
    const earlierToday = await rejection(
      appointments.update({
        id: future.id,
        version: 1,
        startDate: '2026-12-09',
        startTime: '06:00',
      }),
    );
    expect(Object.keys(fieldsOf(earlierToday))).toEqual(['startTime']);
  });

  it('reports a time-only move of a visit dated yesterday on the date', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const e = await rejection(appointments.update({ id, version: 1, startTime: '18:00' }));
    expect(fieldsOf(e)).toEqual({ startDate: PAST_DATE });
  });

  it('treats an unchanged start sent back as no move', async () => {
    const { appointments, db, ownerId, pet, seedPast, updateLogs } = await setup();
    const id = await seedPast();
    // Another Planned visit at the same time: an unmoved visit raises no overlap.
    await seedAppointment(db, ownerId, { petId: pet.id, startsAt: '2026-12-08T15:00:00.000Z' });
    const same = await appointments.update({
      id,
      version: 1,
      title: 'Checkup',
      providerName: 'Harbor Vet',
      startDate: '2026-12-08',
      startTime: '15:00',
      timeZone: 'UTC',
      durationMinutes: 30,
    });
    expect(same).toMatchObject({ startsAt: '2026-12-08T15:00:00.000Z', version: 1 });
    expect(await updateLogs(id)).toEqual([]);
  });

  it('refuses a time skipped by the clock change and asks which repeated time', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const skipped = await rejection(
      appointments.update({
        id: future.id,
        version: 1,
        startDate: '2027-03-14',
        startTime: '02:30',
      }),
    );
    expect(Object.keys(fieldsOf(skipped))).toEqual(['startTime']);
    const twice = await rejection(
      appointments.update({
        id: future.id,
        version: 1,
        startDate: '2027-11-07',
        startTime: '01:30',
      }),
    );
    expect(Object.keys(fieldsOf(twice))).toEqual(['startTime']);
    const later = await appointments.update({
      id: future.id,
      version: 1,
      startDate: '2027-11-07',
      startTime: '01:30',
      repeated: 'LATER',
    });
    expect(later.startsAt).toBe('2027-11-07T06:30:00.000Z');
  });

  it('moves to the other occurrence of a repeated time', async () => {
    const { appointments, valid, updateLogs } = await setup();
    const visit = await appointments.create({
      ...valid,
      startDate: '2027-11-07',
      startTime: '01:30',
      repeated: 'EARLIER',
    });
    expect(visit.startsAt).toBe('2027-11-07T05:30:00.000Z');
    const moved = await appointments.update({ id: visit.id, version: 1, repeated: 'LATER' });
    expect(moved.startsAt).toBe('2027-11-07T06:30:00.000Z');
    expect(await updateLogs(visit.id)).toEqual([{ fields: '["startsAt","endsAt"]' }]);
  });

  it('ignores repeated on a past visit', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const saved = await appointments.update({ id, version: 1, repeated: 'LATER', notes: 'n' });
    expect(saved).toMatchObject({ startsAt: '2026-12-08T15:00:00.000Z', notes: 'n' });
  });

  it('moves the instant when only the zone changes', async () => {
    const { appointments, valid, updateLogs } = await setup();
    const future = await appointments.create(valid);
    const moved = await appointments.update({
      id: future.id,
      version: 1,
      timeZone: 'Europe/London',
    });
    expect(moved).toMatchObject({
      startsAt: '2027-07-15T08:00:00.000Z',
      localStartTime: '09:00',
      timeZone: 'Europe/London',
    });
    expect(await updateLogs(future.id)).toEqual([{ fields: '["startsAt","endsAt","timeZone"]' }]);
  });

  it('refuses an unknown zone', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const e = await rejection(
      appointments.update({ id: future.id, version: 1, timeZone: 'Mars/Base' }),
    );
    expect(Object.keys(fieldsOf(e))).toEqual(['timeZone']);
  });

  it('warns when the new time overlaps another visit', async () => {
    const { appointments, db, ownerId, pet, valid } = await setup();
    const future = await appointments.create(valid);
    await seedAppointment(db, ownerId, { petId: pet.id, startsAt: '2027-07-16T13:00:00.000Z' });
    const e = await rejection(
      appointments.update({ id: future.id, version: 1, startDate: '2027-07-16' }),
    );
    expect(e.code).toBe(ErrorCode.CONFIRMATION_REQUIRED);
  });

  it('reports a bad start next to a bad length', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const e = await rejection(
      appointments.update({
        id: future.id,
        version: 1,
        durationMinutes: 0,
        startDate: '2026-12-08',
      }),
    );
    expect(Object.keys(fieldsOf(e)).sort()).toEqual(['durationMinutes', 'startDate']);
  });

  it('reports a bad date next to an unknown zone', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const e = await rejection(
      appointments.update({
        id: future.id,
        version: 1,
        timeZone: 'Mars/Base',
        startDate: '2026-13-01',
      }),
    );
    expect(Object.keys(fieldsOf(e)).sort()).toEqual(['startDate', 'timeZone']);
  });

  it('keeps editing a visit whose stored zone is no longer listed', async () => {
    const { appointments, db, ownerId, pet } = await setup();
    // US/Eastern still formats dates but isn't in Intl.supportedValuesOf, like a renamed zone.
    const id = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: '2027-01-10T15:00:00.000Z',
      timeZone: 'US/Eastern',
    });
    const saved = await appointments.update({
      id,
      version: 1,
      timeZone: 'US/Eastern',
      startDate: '2027-01-10',
      startTime: '10:00',
      notes: 'n',
    });
    expect(saved).toMatchObject({ notes: 'n', startsAt: '2027-01-10T15:00:00.000Z' });
  });

  it('reports a malformed time next to a past date', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const e = await rejection(appointments.update({ id, version: 1, startTime: '9:00' }));
    expect(fieldsOf(e)).toEqual({
      startDate: ['Choose today or a later date.'],
      startTime: ['Enter a time between 00:00 and 23:59.'],
    });
  });

  it('keeps the local date as the occurrence date across UTC midnight', async () => {
    const { appointments, db, valid } = await setup();
    const occurrence = async (id: string) =>
      (await db.read((c) =>
        c.get<{ d: string }>('SELECT occurrence_date AS d FROM care_records WHERE id = ?', [id]),
      ))!.d;
    // 21:00 in New York is 01:00 UTC the next day.
    const evening = await appointments.create(valid);
    const moved = await appointments.update({
      id: evening.id,
      version: 1,
      startDate: '2027-07-20',
      startTime: '21:00',
    });
    expect(moved.startsAt).toBe('2027-07-21T01:00:00.000Z');
    expect(await occurrence(evening.id)).toBe('2027-07-20');
    // 09:00 in Auckland is 21:00 UTC the day before.
    const morning = await appointments.create({ ...valid, confirmOverlap: true });
    const rezoned = await appointments.update({
      id: morning.id,
      version: 1,
      timeZone: 'Pacific/Auckland',
    });
    expect(rezoned.startsAt).toBe('2027-07-14T21:00:00.000Z');
    expect(await occurrence(morning.id)).toBe('2027-07-15');
  });

  it('refuses a zone change on a Needs Update visit on the date', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const e = await rejection(
      appointments.update({ id, version: 1, timeZone: 'America/New_York' }),
    );
    expect(fieldsOf(e)).toEqual({ startDate: ['Choose today or a later date.'] });
  });

  it("takes today from the visit's zone, not the owner's", async () => {
    // 20:00 UTC: already 10 December for the owner (Asia/Manila), still 9 December in New York.
    const data = await openReadyTestData({ now: new Date('2026-12-09T20:00:00Z') });
    const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
    const visit = await data.appointments.create({
      petId: pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate: '2026-12-12',
      startTime: '09:00',
      timeZone: 'America/New_York',
      durationMinutes: 45,
    });
    const moved = await data.appointments.update({
      id: visit.id,
      version: 1,
      startDate: '2026-12-09',
      startTime: '18:00',
    });
    expect(moved.startsAt).toBe('2026-12-09T23:00:00.000Z');
  });

  it("doesn't raise schedule_version for a length change", async () => {
    const { appointments, valid, scheduleVersion } = await setup();
    const future = await appointments.create(valid);
    await appointments.update({ id: future.id, version: 1, durationMinutes: 60 });
    expect(await scheduleVersion(future.id)).toBe(1);
  });
});

describe('appointments: reschedule and reminders', () => {
  const reminders = async () => {
    const data = await setup();
    const pass = () => createRemindersRepository(data.db, data.deps, data.ownerId).reconcile();
    const rows = (recordId: string) =>
      data.db.read((c) =>
        c.all<{ occurrence_key: string; trigger_at_utc: string; state: string }>(
          `SELECT o.occurrence_key, o.trigger_at_utc, o.state
             FROM reminder_occurrences o
             JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
            WHERE s.care_record_id = ? AND s.care_record_kind = 'APPOINTMENT'`,
          [recordId],
        ),
      );
    return { ...data, pass, rows };
  };

  it('replaces the pending reminder with one for the new start', async () => {
    const { appointments, pet, pass, rows } = await reminders();
    const visit = await appointments.create({
      petId: pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate: '2026-12-11',
      startTime: '12:00',
      timeZone: 'UTC',
      durationMinutes: 30,
    });
    await pass();
    const oldKey = appointmentKey(visit.id, visit.startsAt);
    expect((await rows(visit.id)).filter((r) => r.state === 'PENDING')).toEqual([
      { occurrence_key: oldKey, trigger_at_utc: '2026-12-10T12:00:00.000Z', state: 'PENDING' },
    ]);

    const moved = await appointments.update({ id: visit.id, version: 1, startTime: '14:00' });
    await pass();
    const after = await rows(visit.id);
    expect(after.filter((r) => r.state === 'PENDING')).toEqual([
      {
        occurrence_key: appointmentKey(visit.id, moved.startsAt),
        trigger_at_utc: '2026-12-10T14:00:00.000Z',
        state: 'PENDING',
      },
    ]);
    expect(after.find((r) => r.occurrence_key === oldKey)?.state).not.toBe('PENDING');
  });

  it('reminds a Needs Update visit moved to the future', async () => {
    const { appointments, pass, rows, seedPast } = await reminders();
    const id = await seedPast();
    const moved = await appointments.update({
      id,
      version: 1,
      startDate: '2026-12-12',
      startTime: '12:00',
    });
    await pass();
    expect((await rows(id)).filter((r) => r.state === 'PENDING')).toEqual([
      {
        occurrence_key: appointmentKey(id, moved.startsAt),
        trigger_at_utc: '2026-12-11T12:00:00.000Z',
        state: 'PENDING',
      },
    ]);
  });

  it('adds no reminder after a details edit of a past visit', async () => {
    const { appointments, pass, rows, seedPast } = await reminders();
    const id = await seedPast();
    await appointments.update({ id, version: 1, notes: 'n' });
    await pass();
    expect(await rows(id)).toEqual([]);
  });
});

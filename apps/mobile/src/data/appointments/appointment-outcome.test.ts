import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { Appointment, AppointmentStatus, CreateAppointmentInput } from '../types';
import { createAppointmentRepository } from './appointment-repository';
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
const currentOf = (e: DataError) => (e.details as { current: Appointment }).current;
const NOW = new Date('2026-12-09T12:00:00Z');
const LATER = new Date('2026-12-09T13:00:00Z');
const STALE = 'This visit was changed elsewhere. Review the latest version and try again.';
const NOT_PLANNED = "This visit is no longer planned, so it can't be changed.";
const CANCELED = 'This visit was canceled, so no outcome can be recorded.';
const NOT_STARTED = 'You can record what happened once the visit has started.';
const locked = (label: string) =>
  `This visit is already marked ${label}, so its outcome can't be changed.`;

const archivePet = (db: Database, id: string) =>
  db.write(['pets'], (c) =>
    c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), id]),
  );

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
  /** The repository an hour later, so the outcome's time differs from the creation time. */
  const later = createAppointmentRepository(
    data.db,
    { ...data.deps, now: () => LATER },
    data.ownerId,
  );
  /** A visit that started yesterday (Planned = Needs Update), in UTC. */
  const seedPast = (status: AppointmentStatus = 'PLANNED') =>
    seedAppointment(data.db, data.ownerId, {
      petId: pet.id,
      startsAt: '2026-12-08T15:00:00.000Z',
      status,
    });
  const outcomeLogs = (id: string) =>
    data.db.read((c) =>
      c.all<{ action: string; entity_version: number; fields: string }>(
        `SELECT action, entity_version, fields FROM change_log
          WHERE action IN ('appointment.completed', 'appointment.missed') AND entity_id = ?`,
        [id],
      ),
    );
  const actorOf = (id: string) =>
    data.db.read((c) =>
      c.get<{ outcome_actor_id: string | null }>(
        'SELECT outcome_actor_id FROM appointments WHERE record_id = ?',
        [id],
      ),
    );
  return { ...data, pet, valid, later, seedPast, outcomeLogs, actorOf };
}

describe('appointments: recordOutcome', () => {
  it.each([
    ['COMPLETED', 'appointment.completed'],
    ['MISSED', 'appointment.missed'],
  ] as const)('marks a Needs Update visit %s', async (outcome, action) => {
    const { appointments, later, seedPast, outcomeLogs, actorOf, ownerId } = await setup();
    const id = await seedPast();
    const recorded = await later.recordOutcome({ id, version: 1, outcome });
    expect(recorded).toMatchObject({
      id,
      status: outcome,
      outcomeRecordedAt: LATER.toISOString(),
      version: 2,
      cancelReason: null,
      canceledAt: null,
    });
    expect(await actorOf(id)).toEqual({ outcome_actor_id: ownerId });
    expect(await outcomeLogs(id)).toEqual([
      { action, entity_version: 2, fields: '["status","outcomeRecordedAt"]' },
    ]);
    expect((await appointments.list({ view: 'NEEDS_UPDATE' })).data).toEqual([]);
    const history = await appointments.list({ view: 'HISTORY', status: outcome });
    expect(history.data).toMatchObject([{ id, status: outcome }]);
  });

  it('answers a repeat of the same outcome with the stored visit and writes nothing', async () => {
    const { appointments, db, later, seedPast, outcomeLogs } = await setup();
    const id = await seedPast();
    const first = await later.recordOutcome({ id, version: 1, outcome: 'COMPLETED' });
    const write = vi.spyOn(db, 'write');
    const again = await appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' });
    expect(again).toEqual(first);
    expect(write).not.toHaveBeenCalled();
    expect(await outcomeLogs(id)).toHaveLength(1);
  });

  it('handles a double tap: two outcomes at once', async () => {
    const { appointments, seedPast, outcomeLogs } = await setup();
    const id = await seedPast();
    const both = await Promise.all([
      appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' }),
      appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' }),
    ]);
    for (const result of both) expect(result).toMatchObject({ status: 'COMPLETED', version: 2 });
    expect(await outcomeLogs(id)).toHaveLength(1);
  });

  it.each([
    ['COMPLETED', 'MISSED', 'Completed'],
    ['MISSED', 'COMPLETED', 'Missed'],
  ] as const)('refuses changing a %s outcome', async (stored, asked, label) => {
    const { appointments, seedPast, outcomeLogs } = await setup();
    const id = await seedPast(stored);
    // A wrong version too: the status is reported first.
    for (const version of [1, 99]) {
      const e = await rejection(appointments.recordOutcome({ id, version, outcome: asked }));
      expect(e.code).toBe(ErrorCode.CONFLICT);
      expect(e.message).toBe(locked(label));
      expect(currentOf(e).status).toBe(stored);
    }
    expect(await outcomeLogs(id)).toEqual([]);
  });

  it('refuses a canceled visit', async () => {
    const { appointments, seedPast, outcomeLogs } = await setup();
    const id = await seedPast('CANCELED');
    for (const outcome of ['COMPLETED', 'MISSED'] as const) {
      const e = await rejection(appointments.recordOutcome({ id, version: 1, outcome }));
      expect(e.code).toBe(ErrorCode.CONFLICT);
      expect(e.message).toBe(CANCELED);
      expect(currentOf(e).status).toBe('CANCELED');
    }
    expect(await outcomeLogs(id)).toEqual([]);
  });

  it('refuses a stale version', async () => {
    const { appointments, seedPast, outcomeLogs } = await setup();
    const id = await seedPast();
    const e = await rejection(appointments.recordOutcome({ id, version: 99, outcome: 'MISSED' }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(STALE);
    expect(currentOf(e)).toMatchObject({ status: 'PLANNED', version: 1 });
    expect(await outcomeLogs(id)).toEqual([]);
  });

  it("refuses a visit that hasn't started; cancel still works", async () => {
    const { appointments, valid, outcomeLogs } = await setup();
    const future = await appointments.create(valid);
    const e = await rejection(
      appointments.recordOutcome({ id: future.id, version: 1, outcome: 'COMPLETED' }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({ outcome: [NOT_STARTED] });
    expect(await appointments.get(future.id)).toEqual(future);
    expect(await outcomeLogs(future.id)).toEqual([]);
    expect(await appointments.cancel({ id: future.id, version: 1 })).toMatchObject({
      status: 'CANCELED',
    });
  });

  it('allows exactly the start, not a millisecond before', async () => {
    const { db, ownerId, pet, later } = await setup();
    // Its local date is the next day; the start is still judged as an instant.
    const atStart = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: LATER.toISOString(),
      timeZone: 'Pacific/Kiritimati',
    });
    expect(
      await later.recordOutcome({ id: atStart, version: 1, outcome: 'COMPLETED' }),
    ).toMatchObject({ status: 'COMPLETED', localStartDate: '2026-12-10' });
    const justAfter = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: new Date(LATER.getTime() + 1).toISOString(),
    });
    const e = await rejection(
      later.recordOutcome({ id: justAfter, version: 1, outcome: 'MISSED' }),
    );
    expect(fieldsOf(e)).toEqual({ outcome: [NOT_STARTED] });
    // Behind UTC, the local date is the day before; it is still judged as an instant.
    const behind = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: '2026-12-10T05:00:00.000Z',
      timeZone: 'America/Los_Angeles',
    });
    const early = await rejection(
      later.recordOutcome({ id: behind, version: 1, outcome: 'MISSED' }),
    );
    expect(fieldsOf(early)).toEqual({ outcome: [NOT_STARTED] });
  });

  it('refuses when a cancel lands between its read and its write', async () => {
    const { appointments, seedPast, outcomeLogs } = await setup();
    const id = await seedPast();
    // One job at a time: the cancel's read, the outcome's read, the cancel's write, the outcome's.
    const [canceled, recorded] = await Promise.allSettled([
      appointments.cancel({ id, version: 1 }),
      appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' }),
    ]);
    expect(canceled.status).toBe('fulfilled');
    expect(recorded.status).toBe('rejected');
    const e = (recorded as PromiseRejectedResult).reason as DataError;
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(CANCELED);
    expect(await outcomeLogs(id)).toEqual([]);
  });

  it('refuses when the other outcome lands between its read and its write', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const [missed, completed] = await Promise.allSettled([
      appointments.recordOutcome({ id, version: 1, outcome: 'MISSED' }),
      appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' }),
    ]);
    expect(missed.status).toBe('fulfilled');
    const e = (completed as PromiseRejectedResult).reason as DataError;
    expect(e.message).toBe(locked('Missed'));
  });

  it("is NOT_FOUND for an archived pet's, another owner's or an unknown visit", async () => {
    const { appointments, db, pet, seedPast } = await setup();
    const other = await addOtherOwnerPet(db);
    const othersVisit = await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: '2026-12-08T15:00:00.000Z',
    });
    const archived = await seedPast();
    await archivePet(db, pet.id);
    for (const id of [
      archived,
      othersVisit,
      '01900000-0000-7000-8000-0000000000ff',
      'not-a-uuid',
    ]) {
      const e = await rejection(
        appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' }),
      );
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
    }
  });

  it('refuses a malformed request', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const cases: [unknown, Record<string, string[]>][] = [
      [{ id, version: 1, outcome: 'COMPLETED', reason: 'x' }, { reason: [NOT_ALLOWED] }],
      [{ id, version: 1, outcome: 'CANCELED' }, { outcome: [INVALID] }],
      [{ id, version: 1 }, { outcome: [INVALID] }],
      [{ id, version: '1', outcome: 'MISSED' }, { version: [expect.any(String)] }],
    ];
    for (const [input, fields] of cases) {
      const e = await rejection(
        appointments.recordOutcome(input as Parameters<typeof appointments.recordOutcome>[0]),
      );
      expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(e)).toEqual(fields);
    }
  });

  it('leaves a recorded visit read-only', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    await appointments.recordOutcome({ id, version: 1, outcome: 'COMPLETED' });
    const edit = await rejection(appointments.update({ id, version: 2, notes: 'x' }));
    expect(edit.message).toBe(NOT_PLANNED);
    const cancel = await rejection(appointments.cancel({ id, version: 2 }));
    expect(cancel.message).toBe("This visit is already marked Completed, so it can't be canceled.");
  });

  it('writes only care_records, appointments and change_log', async () => {
    const { appointments, db, seedPast } = await setup();
    const id = await seedPast();
    const write = vi.spyOn(db, 'write');
    await appointments.recordOutcome({ id, version: 1, outcome: 'MISSED' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toEqual(['care_records', 'appointments', 'change_log']);
  });

  it('never records an outcome by itself as time passes', async () => {
    const { db, deps, ownerId, seedPast } = await setup();
    const id = await seedPast();
    const muchLater = createAppointmentRepository(
      db,
      { ...deps, now: () => new Date('2027-06-01T00:00:00Z') },
      ownerId,
    );
    expect(await muchLater.get(id)).toMatchObject({ status: 'PLANNED', outcomeRecordedAt: null });
    expect((await muchLater.list({ view: 'NEEDS_UPDATE' })).data.map((v) => v.id)).toEqual([id]);
  });
});

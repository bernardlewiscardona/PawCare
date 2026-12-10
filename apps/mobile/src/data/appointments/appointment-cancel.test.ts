import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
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
const REASON_ERROR = 'Enter a reason of up to 500 characters.';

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
  /** The repository an hour later, so the cancel's time differs from the creation time. */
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
  const cancelLogs = (id: string) =>
    data.db.read((c) =>
      c.all<{ entity_version: number; fields: string }>(
        "SELECT entity_version, fields FROM change_log WHERE action = 'appointment.canceled' AND entity_id = ?",
        [id],
      ),
    );
  return { ...data, pet, valid, later, seedPast, cancelLogs };
}

describe('appointments: cancel', () => {
  it('cancels a future Planned visit with a reason', async () => {
    const { appointments, later, valid, cancelLogs } = await setup();
    const future = await appointments.create(valid);
    const canceled = await later.cancel({ id: future.id, version: 1, reason: ' Clinic closed ' });
    expect(canceled).toMatchObject({
      id: future.id,
      status: 'CANCELED',
      cancelReason: 'Clinic closed',
      version: 2,
      updatedAt: LATER.toISOString(),
      canceledAt: LATER.toISOString(),
    });
    expect((await appointments.list({ view: 'UPCOMING' })).data).toEqual([]);
    const history = await appointments.list({ view: 'HISTORY', status: 'CANCELED' });
    expect(history.data).toMatchObject([
      { id: future.id, cancelReason: 'Clinic closed', canceledAt: LATER.toISOString() },
    ]);
    expect(await cancelLogs(future.id)).toEqual([
      { entity_version: 2, fields: '["status","cancelReason"]' },
    ]);
  });

  it('cancels a Needs Update visit: no cutoff after the start', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const canceled = await appointments.cancel({ id, version: 1 });
    expect(canceled).toMatchObject({ status: 'CANCELED', cancelReason: null, version: 2 });
    expect((await appointments.list({ view: 'NEEDS_UPDATE' })).data).toEqual([]);
  });

  it('stores a blank reason as no reason', async () => {
    const { appointments, valid, cancelLogs } = await setup();
    const future = await appointments.create(valid);
    const canceled = await appointments.cancel({ id: future.id, version: 1, reason: '   ' });
    expect(canceled.cancelReason).toBeNull();
    expect(await cancelLogs(future.id)).toEqual([{ entity_version: 2, fields: '["status"]' }]);
  });

  it('answers a repeated cancel with the canceled visit and writes nothing', async () => {
    const { appointments, db, later, valid, cancelLogs } = await setup();
    const future = await appointments.create(valid);
    const first = await later.cancel({ id: future.id, version: 1, reason: 'Clinic closed' });
    const write = vi.spyOn(db, 'write');
    const again = await appointments.cancel({ id: future.id, version: 1, reason: 'Other' });
    expect(again).toEqual(first);
    expect(write).not.toHaveBeenCalled();
    expect(await cancelLogs(future.id)).toHaveLength(1);
  });

  it('handles a double tap: two cancels at once', async () => {
    const { appointments, valid, cancelLogs } = await setup();
    const future = await appointments.create(valid);
    const both = await Promise.all([
      appointments.cancel({ id: future.id, version: 1 }),
      appointments.cancel({ id: future.id, version: 1 }),
    ]);
    for (const result of both) expect(result).toMatchObject({ status: 'CANCELED', version: 2 });
    expect(await cancelLogs(future.id)).toHaveLength(1);
  });

  it.each([
    ['COMPLETED', 'Completed'],
    ['MISSED', 'Missed'],
  ] as const)('refuses a %s visit with its status', async (status, label) => {
    const { appointments, seedPast, cancelLogs } = await setup();
    const id = await seedPast(status);
    // A wrong version too: the status is reported first.
    for (const version of [1, 99]) {
      const e = await rejection(appointments.cancel({ id, version }));
      expect(e.code).toBe(ErrorCode.CONFLICT);
      expect(e.message).toBe(`This visit is already marked ${label}, so it can't be canceled.`);
      expect(currentOf(e).status).toBe(status);
    }
    expect(await cancelLogs(id)).toEqual([]);
  });

  it('refuses when an edit lands between its read and its write', async () => {
    const { appointments, valid, cancelLogs } = await setup();
    const future = await appointments.create(valid);
    // One job at a time: the update's read, the cancel's read, the update's write, the cancel's.
    const [updated, canceled] = await Promise.allSettled([
      appointments.update({ id: future.id, version: 1, notes: 'Bring the card' }),
      appointments.cancel({ id: future.id, version: 1 }),
    ]);
    expect(updated.status).toBe('fulfilled');
    expect(canceled.status).toBe('rejected');
    const e = (canceled as PromiseRejectedResult).reason as DataError;
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(STALE);
    expect(currentOf(e)).toMatchObject({ version: 2, notes: 'Bring the card' });
    expect(await cancelLogs(future.id)).toEqual([]);
  });

  it('refuses when an outcome lands between its read and its write', async () => {
    const { appointments, db, ownerId, seedPast, cancelLogs } = await setup();
    const id = await seedPast();
    const [canceled] = await Promise.allSettled([
      appointments.cancel({ id, version: 1 }),
      db.write(['care_records', 'appointments'], async (c) => {
        await c.run('UPDATE care_records SET version = version + 1 WHERE id = ?', [id]);
        await c.run(
          `UPDATE appointments SET status = 'COMPLETED', outcome_recorded_at = ?, outcome_actor_id = ?
            WHERE record_id = ?`,
          [NOW.toISOString(), ownerId, id],
        );
      }),
    ]);
    expect(canceled.status).toBe('rejected');
    const e = (canceled as PromiseRejectedResult).reason as DataError;
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe("This visit is already marked Completed, so it can't be canceled.");
    expect(currentOf(e).status).toBe('COMPLETED');
    expect(await cancelLogs(id)).toEqual([]);
  });

  it('refuses a stale version', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    await appointments.update({ id: future.id, version: 1, notes: 'Bring the card' });
    const e = await rejection(appointments.cancel({ id: future.id, version: 1 }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(STALE);
    expect(currentOf(e).version).toBe(2);
    expect((await appointments.get(future.id)).status).toBe('PLANNED');
  });

  it("hides an archived pet's visit", async () => {
    const { appointments, db, pet, seedPast } = await setup();
    const id = await seedPast();
    await archivePet(db, pet.id);
    const e = await rejection(appointments.cancel({ id, version: 1 }));
    expect(e.code).toBe(ErrorCode.NOT_FOUND);
    expect((await appointments.get(id)).status).toBe('PLANNED');
  });

  it("hides other owners' and unknown visits", async () => {
    const { appointments, db, deps } = await setup();
    const other = await addOtherOwnerPet(db);
    const theirs = await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: '2027-01-10T10:00:00.000Z',
    });
    for (const id of [theirs, deps.newId(), 'not-a-uuid']) {
      const e = await rejection(appointments.cancel({ id, version: 1 }));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
    }
  });

  it('checks the reason: 500 characters at most', async () => {
    const { appointments, valid, seedPast } = await setup();
    const future = await appointments.create(valid);
    const e = await rejection(
      appointments.cancel({ id: future.id, version: 1, reason: 'x'.repeat(501) }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e).reason).toEqual([REASON_ERROR]);
    expect((await appointments.get(future.id)).status).toBe('PLANNED');
    const saved = await appointments.cancel({ id: future.id, version: 1, reason: 'x'.repeat(500) });
    expect(saved.cancelReason).toHaveLength(500);
    // Characters, not UTF-16 units or bytes: 500 emoji pass the rule and the column's CHECK.
    const emoji = await appointments.cancel({
      id: await seedPast(),
      version: 1,
      reason: '🐶'.repeat(500),
    });
    expect(emoji.cancelReason).toBe('🐶'.repeat(500));
  });

  it('checks the shape', async () => {
    const { appointments, valid, pet } = await setup();
    const future = await appointments.create(valid);
    const cases: [unknown, string][] = [
      [{ id: future.id, version: 1, petId: pet.id }, 'petId'],
      [{ id: future.id, version: 1, reason: 5 }, 'reason'],
      [{ id: future.id, version: 0 }, 'version'],
      [{ id: 7, version: 1 }, 'id'],
    ];
    for (const [input, field] of cases) {
      const e = await rejection(appointments.cancel(input as never));
      expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(e)[field]).toBeDefined();
    }
  });

  it('makes a canceled visit read-only', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    await appointments.cancel({ id: future.id, version: 1 });
    const e = await rejection(appointments.update({ id: future.id, version: 2, notes: 'x' }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(NOT_PLANNED);
  });

  it('writes only care_records, appointments and change_log', async () => {
    const { appointments, db, valid } = await setup();
    const future = await appointments.create(valid);
    const write = vi.spyOn(db, 'write');
    await appointments.cancel({ id: future.id, version: 1 });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toEqual(['care_records', 'appointments', 'change_log']);
  });
});

import { describe, expect, it } from 'vitest';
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
  /** The repository an hour later, so an edit's `updatedAt` differs from `createdAt`. */
  const later = createAppointmentRepository(
    data.db,
    { ...data.deps, now: () => LATER },
    data.ownerId,
  );
  /** A Planned visit that started yesterday (Needs Update), 30 minutes long, in UTC. */
  const seedPast = (status: AppointmentStatus = 'PLANNED') =>
    seedAppointment(data.db, data.ownerId, {
      petId: pet.id,
      startsAt: '2026-12-08T15:00:00.000Z',
      status,
    });
  const updateLogs = (id: string) =>
    data.db.read((c) =>
      c.all<{ entity_version: number; fields: string }>(
        "SELECT entity_version, fields FROM change_log WHERE action = 'appointment.updated' AND entity_id = ?",
        [id],
      ),
    );
  return { ...data, pet, valid, later, seedPast, updateLogs };
}

describe('appointments: update details', () => {
  it('keeps the ID and returns the latest details', async () => {
    const { appointments, later, valid } = await setup();
    const future = await appointments.create(valid);
    const updated = await later.update({
      id: future.id,
      version: 1,
      title: ' Dental check ',
      notes: 'Fasting from 8',
    });
    expect(updated).toMatchObject({
      id: future.id,
      title: 'Dental check',
      notes: 'Fasting from 8',
      startsAt: '2027-07-15T13:00:00.000Z',
      status: 'PLANNED',
      version: 2,
      createdAt: NOW.toISOString(),
      updatedAt: LATER.toISOString(),
    });
    expect(await appointments.get(future.id)).toEqual(updated);
  });

  it('logs only the changed fields', async () => {
    const { appointments, valid, updateLogs } = await setup();
    const future = await appointments.create(valid);
    await appointments.update({
      id: future.id,
      version: 1,
      title: 'Dental check',
      providerName: 'Harbor Vet',
      notes: 'Fasting from 8',
    });
    expect(await updateLogs(future.id)).toEqual([
      { entity_version: 2, fields: '["title","notes"]' },
    ]);
  });

  it('edits a Needs Update visit and keeps its past start', async () => {
    const { appointments, seedPast } = await setup();
    const id = await seedPast();
    const updated = await appointments.update({
      id,
      version: 1,
      providerName: 'Bay Clinic',
      location: 'Pier 3',
    });
    expect(updated).toMatchObject({
      providerName: 'Bay Clinic',
      location: 'Pier 3',
      startsAt: '2026-12-08T15:00:00.000Z',
      status: 'PLANNED',
      version: 2,
    });
  });

  it("changes a past visit's length without moving it", async () => {
    const { appointments, seedPast, updateLogs } = await setup();
    const id = await seedPast();
    const updated = await appointments.update({ id, version: 1, durationMinutes: 90 });
    expect(updated).toMatchObject({
      startsAt: '2026-12-08T15:00:00.000Z',
      endsAt: '2026-12-08T16:30:00.000Z',
      durationMinutes: 90,
    });
    expect(await updateLogs(id)).toEqual([{ entity_version: 2, fields: '["endsAt"]' }]);
  });

  it('clears optional text with null or blank', async () => {
    const { appointments, valid, updateLogs } = await setup();
    const future = await appointments.create({ ...valid, location: 'Pier 3', notes: 'x' });
    const updated = await appointments.update({
      id: future.id,
      version: 1,
      location: '   ',
      notes: null,
    });
    expect(updated).toMatchObject({ location: null, notes: null });
    expect(await updateLogs(future.id)).toEqual([
      { entity_version: 2, fields: '["location","notes"]' },
    ]);
  });

  it('refuses a blank title and lists every field error together', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const e = await rejection(
      appointments.update({
        id: future.id,
        version: 1,
        title: '  ',
        durationMinutes: 0,
        location: 'x'.repeat(501),
      }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(Object.keys(fieldsOf(e)).sort()).toEqual(['durationMinutes', 'location', 'title']);
    expect((await appointments.get(future.id)).version).toBe(1);
  });

  it('writes nothing when nothing changed', async () => {
    const { appointments, later, valid, updateLogs } = await setup();
    const future = await appointments.create(valid);
    const same = await later.update({ id: future.id, version: 1, title: 'Annual checkup' });
    expect(same).toMatchObject({ version: 1, updatedAt: NOW.toISOString() });
    expect(await updateLogs(future.id)).toEqual([]);
  });

  it("doesn't wake watchers when nothing changed", async () => {
    const { appointments, db, valid } = await setup();
    const future = await appointments.create(valid);
    const heard: string[][] = [];
    const stop = db.subscribe((tables) => heard.push([...tables]));
    await appointments.update({ id: future.id, version: 1, title: 'Annual checkup', notes: null });
    stop();
    expect(heard).toEqual([]);
  });

  it('refuses a stale version with the current visit', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    await appointments.update({ id: future.id, version: 1, notes: 'first' });
    const e = await rejection(appointments.update({ id: future.id, version: 1, notes: 'y' }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(STALE);
    expect(currentOf(e)).toMatchObject({ version: 2, notes: 'first' });
  });

  it('refuses a stale edit that changes nothing', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    await appointments.update({ id: future.id, version: 1, notes: 'first' });
    const e = await rejection(
      appointments.update({ id: future.id, version: 1, title: 'Annual checkup' }),
    );
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(STALE);
  });

  it('writes nothing when a stale edit is refused', async () => {
    const { appointments, valid, updateLogs } = await setup();
    const future = await appointments.create(valid);
    const first = await appointments.update({ id: future.id, version: 1, notes: 'first' });
    await rejection(appointments.update({ id: future.id, version: 1, notes: 'y', title: 'z' }));
    expect(await appointments.get(future.id)).toEqual(first);
    expect(await updateLogs(future.id)).toHaveLength(1);
  });

  it('refuses a visit that is no longer planned', async () => {
    const { appointments, seedPast } = await setup();
    for (const status of ['CANCELED', 'COMPLETED', 'MISSED'] as const) {
      const id = await seedPast(status);
      // A wrong version too: the status is reported first.
      const e = await rejection(appointments.update({ id, version: 7, notes: 'n' }));
      expect(e.code).toBe(ErrorCode.CONFLICT);
      expect(e.message).toBe(NOT_PLANNED);
      expect(currentOf(e).status).toBe(status);
    }
  });

  it("hides an archived pet's visit", async () => {
    const { appointments, db, pet, seedPast } = await setup();
    const id = await seedPast();
    await archivePet(db, pet.id);
    const e = await rejection(appointments.update({ id, version: 1, notes: 'n' }));
    expect(e.code).toBe(ErrorCode.NOT_FOUND);
    expect((await appointments.get(id)).id).toBe(id);
  });

  it("hides other owners' and unknown visits", async () => {
    const { appointments, db, deps } = await setup();
    const other = await addOtherOwnerPet(db);
    const theirs = await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: '2027-01-10T10:00:00.000Z',
    });
    for (const id of [theirs, deps.newId(), 'not-a-uuid']) {
      const e = await rejection(appointments.update({ id, version: 1, notes: 'n' }));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
    }
  });

  it('warns when a new length overlaps another visit', async () => {
    const { appointments, db, ownerId, pet, valid } = await setup();
    const future = await appointments.create(valid);
    const second = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: '2027-07-15T14:00:00.000Z',
    });
    const e = await rejection(
      appointments.update({ id: future.id, version: 1, durationMinutes: 90 }),
    );
    expect(e.code).toBe(ErrorCode.CONFIRMATION_REQUIRED);
    const details = e.details as {
      warnings: { startTime: string[] };
      overlaps: { id: string }[];
    };
    expect(details.overlaps.map((o) => o.id)).toEqual([second]);
    expect(details.warnings.startTime).toHaveLength(1);

    const saved = await appointments.update({
      id: future.id,
      version: 1,
      durationMinutes: 90,
      confirmOverlap: true,
    });
    expect(saved).toMatchObject({ durationMinutes: 90, version: 2 });
  });

  it('never overlaps itself', async () => {
    const { appointments, valid } = await setup();
    const future = await appointments.create(valid);
    const saved = await appointments.update({ id: future.id, version: 1, durationMinutes: 60 });
    expect(saved).toMatchObject({ endsAt: '2027-07-15T14:00:00.000Z', version: 2 });
  });

  it('does not warn about an overlap a details-only edit leaves alone', async () => {
    const { appointments, valid } = await setup();
    const first = await appointments.create(valid);
    await appointments.create({ ...valid, confirmOverlap: true });
    const saved = await appointments.update({ id: first.id, version: 1, notes: 'z' });
    expect(saved).toMatchObject({ notes: 'z', version: 2 });
  });
});

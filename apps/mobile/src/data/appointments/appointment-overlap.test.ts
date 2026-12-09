import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
import { openReadyTestData } from '../testing/test-data';
import type { AppointmentOverlap, CreateAppointmentInput } from '../types';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

interface OverlapDetails {
  warnings: Record<string, string[]>;
  overlaps: AppointmentOverlap[];
}

const NOW = new Date('2026-12-09T12:00:00Z');
const WARNING =
  'This overlaps "Annual checkup" on 2027-07-15, 09:00–09:45 (America/New_York). Save anyway?';

const count = (db: Database) =>
  db.read(async (c) => (await c.get<{ n: number }>('SELECT count(*) AS n FROM appointments'))!.n);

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
  return { ...data, pet, valid };
}

describe('appointments: overlap warning', () => {
  it('warns on an overlapping Planned visit for the same pet', async () => {
    const { appointments, valid, db } = await setup();
    const first = await appointments.create(valid);
    const e = await rejection(appointments.create({ ...valid, startTime: '09:30' }));
    expect(e.code).toBe(ErrorCode.CONFIRMATION_REQUIRED);
    const details = e.details as OverlapDetails;
    expect(details.warnings).toEqual({ startTime: [WARNING] });
    expect(details.overlaps).toEqual([
      {
        id: first.id,
        title: 'Annual checkup',
        localStartDate: '2027-07-15',
        localStartTime: '09:00',
        localEndDate: '2027-07-15',
        localEndTime: '09:45',
        timeZone: 'America/New_York',
      },
    ]);
    expect(await count(db)).toBe(1);
  });

  it('saves with confirmOverlap', async () => {
    const { appointments, valid, db } = await setup();
    await appointments.create(valid);
    const second = await appointments.create({
      ...valid,
      startTime: '09:30',
      confirmOverlap: true,
    });
    expect(second.status).toBe('PLANNED');
    expect(await count(db)).toBe(2);
  });

  it('an identical second save warns (double tap)', async () => {
    const { appointments, valid, db } = await setup();
    await appointments.create(valid);
    expect((await rejection(appointments.create(valid))).code).toBe(
      ErrorCode.CONFIRMATION_REQUIRED,
    );
    expect(await count(db)).toBe(1);
  });

  it('lists every overlapping visit by start', async () => {
    const { appointments, valid } = await setup();
    const late = await appointments.create({ ...valid, startTime: '10:00' });
    const early = await appointments.create({ ...valid, startTime: '08:00', durationMinutes: 90 });
    const e = await rejection(
      appointments.create({ ...valid, startTime: '09:00', durationMinutes: 120 }),
    );
    const details = e.details as OverlapDetails;
    expect(details.overlaps.map((o) => o.id)).toEqual([early.id, late.id]);
    expect(details.warnings.startTime).toHaveLength(2);
  });

  it("touching visits don't warn", async () => {
    const { appointments, valid, db } = await setup();
    await appointments.create(valid);
    await appointments.create({ ...valid, startTime: '09:45' });
    await appointments.create({ ...valid, startTime: '08:15' });
    expect(await count(db)).toBe(3);
  });

  it("another pet's visit doesn't warn", async () => {
    const { appointments, valid, pets, db } = await setup();
    await appointments.create(valid);
    const other = await pets.create({ name: 'Pip', species: 'DOG' });
    await appointments.create({ ...valid, petId: other.id });
    expect(await count(db)).toBe(2);
  });

  it("visits that aren't Planned don't warn", async () => {
    const { appointments, valid, db } = await setup();
    const first = await appointments.create(valid);
    await db.write(['appointments'], (c) =>
      c.run(
        "UPDATE appointments SET status = 'CANCELED', cancel_reason = 'Moved' WHERE record_id = ?",
        [first.id],
      ),
    );
    await appointments.create(valid);
    expect(await count(db)).toBe(2);
  });

  it('a visit in progress still warns', async () => {
    const { appointments, valid, pet, db, ownerId } = await setup();
    const id = '01900000-0000-7000-8000-0000000000d1';
    const at = NOW.toISOString();
    await db.write(['care_records', 'appointments'], async (c) => {
      await c.run(
        `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
         VALUES (?, ?, ?, 'APPOINTMENT', '2026-12-09', ?, ?)`,
        [id, ownerId, pet.id, at, at],
      );
      await c.run(
        `INSERT INTO appointments (record_id, owner_id, pet_id, title, provider_name, starts_at_utc, ends_at_utc, time_zone)
         VALUES (?, ?, ?, 'Surgery', 'Harbor Vet', '2026-12-09T11:00:00.000Z', '2026-12-09T13:00:00.000Z', 'UTC')`,
        [id, ownerId, pet.id],
      );
    });
    const e = await rejection(
      appointments.create({
        ...valid,
        startDate: '2026-12-09',
        startTime: '12:30',
        timeZone: 'UTC',
        durationMinutes: 30,
      }),
    );
    expect(e.code).toBe(ErrorCode.CONFIRMATION_REQUIRED);
    expect((e.details as OverlapDetails).overlaps.map((o) => o.id)).toEqual([id]);
  });

  it('field errors come before the overlap', async () => {
    const { appointments, valid } = await setup();
    await appointments.create(valid);
    const e = await rejection(appointments.create({ ...valid, title: '' }));
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
  });
});

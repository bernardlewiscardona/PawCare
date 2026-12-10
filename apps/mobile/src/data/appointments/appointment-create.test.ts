import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreateAppointmentInput } from '../types';
import { createAppointmentRepository } from './appointment-repository';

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

const archivePet = (db: Database, id: string) =>
  db.write(['pets'], (c) =>
    c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), id]),
  );

const count = (db: Database, table: string) =>
  db.read(async (c) => (await c.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n);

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

describe('appointments: create', () => {
  it('saves one Planned appointment', async () => {
    const { appointments, valid, pet, db } = await setup();
    const created = await appointments.create(valid);
    expect(created).toMatchObject({
      petId: pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      providerContact: null,
      location: null,
      notes: null,
      startsAt: '2027-07-15T13:00:00.000Z',
      endsAt: '2027-07-15T13:45:00.000Z',
      timeZone: 'America/New_York',
      localStartDate: '2027-07-15',
      localStartTime: '09:00',
      durationMinutes: 45,
      status: 'PLANNED',
      provenance: 'OWNER_ENTERED',
      version: 1,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    const parents = await db.read((c) =>
      c.all('SELECT id, kind, occurrence_date FROM care_records'),
    );
    expect(parents).toEqual([
      { id: created.id, kind: 'APPOINTMENT', occurrence_date: '2027-07-15' },
    ]);
    expect(await count(db, 'appointments')).toBe(1);
    const log = await db.read((c) =>
      c.all(
        "SELECT entity_type, entity_id, action, fields FROM change_log WHERE action LIKE 'appointment.%'",
      ),
    );
    expect(log).toEqual([
      {
        entity_type: 'care_record',
        entity_id: created.id,
        action: 'appointment.created',
        fields: '["title","providerName","startsAt","endsAt","timeZone"]',
      },
    ]);
  });

  it('keeps optional fields, trimmed', async () => {
    const { appointments, valid, db } = await setup();
    const created = await appointments.create({
      ...valid,
      providerContact: ' +1 555 0100 ',
      location: '12 Pier St',
      notes: 'Bring records',
    });
    expect(created).toMatchObject({
      providerContact: '+1 555 0100',
      location: '12 Pier St',
      notes: 'Bring records',
    });
    const fields = await db.read(
      async (c) =>
        (await c.get<{ fields: string }>(
          "SELECT fields FROM change_log WHERE action = 'appointment.created'",
        ))!.fields,
    );
    expect(JSON.parse(fields)).toEqual([
      'title',
      'providerName',
      'startsAt',
      'endsAt',
      'timeZone',
      'providerContact',
      'location',
      'notes',
    ]);
  });

  it('stores blank optional fields as null', async () => {
    const { appointments, valid } = await setup();
    const created = await appointments.create({
      ...valid,
      providerContact: '   ',
      location: ' ',
      notes: '',
    });
    expect(created).toMatchObject({ providerContact: null, location: null, notes: null });
  });

  it('returns nothing booking-like', async () => {
    const { appointments, valid } = await setup();
    const created = await appointments.create(valid);
    expect(Object.keys(created).sort()).toEqual(
      [
        'id',
        'petId',
        'title',
        'providerName',
        'providerContact',
        'location',
        'notes',
        'startsAt',
        'endsAt',
        'timeZone',
        'localStartDate',
        'localStartTime',
        'durationMinutes',
        'status',
        'cancelReason',
        'canceledAt',
        'outcomeRecordedAt',
        'provenance',
        'version',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
  });

  it('lists every field error together', async () => {
    const { appointments, valid, db } = await setup();
    const e = await rejection(
      appointments.create({
        ...valid,
        title: '',
        providerName: 'x'.repeat(151),
        durationMinutes: 0,
        notes: 'x'.repeat(2001),
      }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({
      title: ['Enter a title of 1–150 characters.'],
      providerName: ['Enter a clinic or provider name of 1–150 characters.'],
      durationMinutes: ['Enter a length of 1–480 minutes.'],
      notes: ['Keep notes to 2,000 characters.'],
    });
    expect(await count(db, 'care_records')).toBe(0);
  });

  it('refuses a past start, a skipped time and an unchosen repeated time', async () => {
    const { appointments, valid } = await setup();
    const past = await rejection(
      appointments.create({ ...valid, startDate: '2026-12-09', startTime: '06:00' }),
    );
    expect(fieldsOf(past)).toEqual({ startTime: ['Choose a time in the future.'] });
    const skipped = await rejection(
      appointments.create({ ...valid, startDate: '2027-03-14', startTime: '02:30' }),
    );
    expect(fieldsOf(skipped)).toEqual({
      startTime: [
        "This time doesn't exist on that date because the clocks changed. Choose another time.",
      ],
    });
    const twice = await rejection(
      appointments.create({ ...valid, startDate: '2027-11-07', startTime: '01:30' }),
    );
    expect(fieldsOf(twice)).toEqual({
      startTime: ['This time happens twice on that date. Choose the earlier or the later one.'],
    });
    const later = await appointments.create({
      ...valid,
      startDate: '2027-11-07',
      startTime: '01:30',
      repeated: 'LATER',
    });
    expect(later.startsAt).toBe('2027-11-07T06:30:00.000Z');
  });

  it('puts a past date on startDate, and an earlier time today on startTime', async () => {
    const { appointments, valid } = await setup();
    const yesterday = await rejection(
      appointments.create({ ...valid, startDate: '2026-12-08', startTime: '10:00' }),
    );
    expect(fieldsOf(yesterday)).toEqual({ startDate: ['Choose today or a later date.'] });
    const earlierToday = await rejection(
      appointments.create({ ...valid, startDate: '2026-12-09', startTime: '06:00' }),
    );
    expect(fieldsOf(earlierToday)).toEqual({ startTime: ['Choose a time in the future.'] });
  });

  it('reports a malformed time next to a past date', async () => {
    const { appointments, valid } = await setup();
    const e = await rejection(
      appointments.create({ ...valid, startDate: '2026-12-08', startTime: '9:00' }),
    );
    expect(fieldsOf(e)).toEqual({
      startDate: ['Choose today or a later date.'],
      startTime: ['Enter a time between 00:00 and 23:59.'],
    });
  });

  it('refuses a date that does not exist on startDate', async () => {
    const { appointments, valid } = await setup();
    const e = await rejection(appointments.create({ ...valid, startDate: '2027-02-30' }));
    expect(Object.keys(fieldsOf(e))).toEqual(['startDate']);
  });

  it('reads the duration from UTC across the fall-back', async () => {
    const { appointments, valid } = await setup();
    const created = await appointments.create({
      ...valid,
      startDate: '2027-11-07',
      startTime: '01:30',
      repeated: 'EARLIER',
      durationMinutes: 60,
    });
    const read = await appointments.get(created.id);
    expect(read).toMatchObject({
      startsAt: '2027-11-07T05:30:00.000Z',
      endsAt: '2027-11-07T06:30:00.000Z',
      durationMinutes: 60,
      localStartDate: '2027-11-07',
      localStartTime: '01:30',
    });
  });

  it("keeps the visit's own zone, not the owner's", async () => {
    const { appointments, valid, owner } = await setup();
    expect((await owner.get()).timeZone).toBe('Asia/Manila');
    const created = await appointments.create(valid);
    expect(created.timeZone).toBe('America/New_York');
    expect(created.localStartTime).toBe('09:00');
  });

  it('refuses an unknown zone', async () => {
    const { appointments, valid } = await setup();
    const e = await rejection(appointments.create({ ...valid, timeZone: 'Mars/Base' }));
    expect(fieldsOf(e)).toEqual({ timeZone: ['Choose a valid time zone.'] });
  });

  it('refuses the wrong shape', async () => {
    const { appointments, valid } = await setup();
    const raw = (input: unknown) => rejection(appointments.create(input as CreateAppointmentInput));
    expect(fieldsOf(await raw({ ...valid, slot: 'A1' }))).toEqual({ slot: [NOT_ALLOWED] });
    expect(fieldsOf(await raw({ ...valid, durationMinutes: '45' }))).toEqual({
      durationMinutes: [INVALID],
    });
    const { startDate: _omit, ...missing } = valid;
    expect(fieldsOf(await raw(missing))).toEqual({ startDate: [REQUIRED] });
    expect(fieldsOf(await raw({ ...valid, repeated: 'BOTH' }))).toEqual({ repeated: [INVALID] });
    expect(fieldsOf(await raw({ ...valid, confirmOverlap: 'yes' }))).toEqual({
      confirmOverlap: [INVALID],
    });
    expect(fieldsOf(await raw({ ...valid, notes: 3 }))).toEqual({ notes: [INVALID] });
  });

  it("is NOT_FOUND for an archived, unknown, malformed or another owner's pet", async () => {
    const { appointments, valid, pet, db } = await setup();
    const other = await addOtherOwnerPet(db);
    for (const petId of [other.petId, '01900000-0000-7000-8000-0000000000ff', 'not-a-uuid']) {
      expect((await rejection(appointments.create({ ...valid, petId }))).code).toBe(
        ErrorCode.NOT_FOUND,
      );
    }
    await archivePet(db, pet.id);
    expect((await rejection(appointments.create(valid))).code).toBe(ErrorCode.NOT_FOUND);
    expect(await count(db, 'care_records')).toBe(0);
  });

  it('writes nothing when a step fails', async () => {
    const { valid, db, deps, ownerId } = await setup();
    let calls = 0;
    const failing = createAppointmentRepository(
      db,
      { ...deps, newId: () => (calls++ === 0 ? deps.newId() : 'bad') },
      ownerId,
    );
    await expect(failing.create(valid)).rejects.toThrow(/CHECK/);
    expect(await count(db, 'care_records')).toBe(0);
    expect(await count(db, 'appointments')).toBe(0);
  });
});

describe('appointments: get', () => {
  it('returns the appointment, also when its pet is archived', async () => {
    const { appointments, valid, pet, db } = await setup();
    const created = await appointments.create(valid);
    expect(await appointments.get(created.id)).toEqual(created);
    await archivePet(db, pet.id);
    expect(await appointments.get(created.id)).toEqual(created);
  });

  it("is NOT_FOUND for an unknown, malformed or another owner's appointment", async () => {
    const { appointments, valid, db } = await setup();
    const other = await addOtherOwnerPet(db);
    const theirs = '01900000-0000-7000-8000-0000000000c1';
    const at = NOW.toISOString();
    await db.write(['care_records', 'appointments'], async (c) => {
      await c.run(
        `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
         VALUES (?, ?, ?, 'APPOINTMENT', '2027-07-15', ?, ?)`,
        [theirs, other.ownerId, other.petId, at, at],
      );
      await c.run(
        `INSERT INTO appointments (record_id, owner_id, pet_id, title, provider_name, starts_at_utc, ends_at_utc, time_zone)
         VALUES (?, ?, ?, 'Theirs', 'Vet', '2027-07-15T13:00:00.000Z', '2027-07-15T13:30:00.000Z', 'UTC')`,
        [theirs, other.ownerId, other.petId],
      );
    });
    await appointments.create(valid);
    for (const id of [theirs, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await rejection(appointments.get(id))).code).toBe(ErrorCode.NOT_FOUND);
    }
  });
});

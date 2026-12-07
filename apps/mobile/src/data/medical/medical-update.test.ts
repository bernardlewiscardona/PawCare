import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { CHOOSE_EVENT_TYPE, INVALID, NOT_ALLOWED, VERSION } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { MedicalEvent } from '../types';
import { createMedicalRepository } from './medical-repository';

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
const currentOf = (e: DataError) => (e.details as { current: MedicalEvent }).current;
const FUTURE = "A medical event can't be in the future. Add planned visits in Appointments.";
const LATER = new Date('2026-11-24T09:30:00Z');

async function setup(birthDate?: string) {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate });
  const event = await data.medical.create({
    petId: pet.id,
    eventType: 'VISIT',
    title: 'Check-up',
    occurrenceDate: '2026-11-20',
    notes: 'Healthy',
    providerName: 'Dr Cruz',
  });
  const at = (now: Date) =>
    createMedicalRepository(data.db, { ...data.deps, now: () => now }, data.ownerId);
  return { ...data, pet, event, at };
}

const lastLog = (db: Database) =>
  db.read((c) =>
    c.get<{ action: string; entity_version: number; fields: string }>(
      `SELECT action, entity_version, fields FROM change_log
       WHERE entity_type = 'care_record' ORDER BY rowid DESC LIMIT 1`,
    ),
  );

const snapshot = (db: Database) =>
  db.read(async (c) => ({
    records: await c.all('SELECT * FROM care_records ORDER BY id'),
    medical: await c.all('SELECT * FROM medical_events ORDER BY record_id'),
    logs: (await c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'))!.n,
  }));

describe('medical repository: update', () => {
  it('corrects fields and keeps history', async () => {
    const { medical, event, at, db } = await setup();
    const updated = await at(LATER).update({
      id: event.id,
      version: 1,
      eventType: 'DIAGNOSIS',
      title: ' Ear infection ',
      notes: 'Drops for a week',
      providerName: 'Dr Reyes',
    });
    expect(updated).toEqual({
      ...event,
      eventType: 'DIAGNOSIS',
      title: 'Ear infection',
      notes: 'Drops for a week',
      providerName: 'Dr Reyes',
      version: 2,
      updatedAt: LATER.toISOString(),
    });
    expect(await medical.get(event.id)).toEqual(updated);
    expect(await lastLog(db)).toEqual({
      action: 'medical_event.updated',
      entity_version: 2,
      fields: '["eventType","title","notes","providerName"]',
    });
  });

  it('changes the date on the care record', async () => {
    const { medical, timeline, pet, event } = await setup();
    const other = await medical.create({
      petId: pet.id,
      eventType: 'VISIT',
      title: 'Vaccine visit',
      occurrenceDate: '2026-11-15',
    });
    const updated = await medical.update({
      id: event.id,
      version: 1,
      occurrenceDate: '2026-11-10',
    });
    expect(updated.occurrenceDate).toBe('2026-11-10');
    const page = await timeline.list({ petId: pet.id });
    expect(page.data.map((e) => [e.id, e.date])).toEqual([
      [other.id, '2026-11-15'],
      [event.id, '2026-11-10'],
    ]);
  });

  it('clears notes and provider with null', async () => {
    const { medical, event } = await setup();
    const updated = await medical.update({
      id: event.id,
      version: 1,
      notes: null,
      providerName: null,
    });
    expect(updated).toMatchObject({ notes: null, providerName: null, version: 2 });
  });

  it('stores blank notes as null', async () => {
    const { medical, event } = await setup();
    const updated = await medical.update({ id: event.id, version: 1, notes: '   ' });
    expect(updated).toMatchObject({ notes: null, version: 2 });
  });

  it('returns the record unchanged when nothing changed', async () => {
    const { medical, event, db } = await setup();
    const before = await snapshot(db);
    const same = await medical.update({
      id: event.id,
      version: 1,
      eventType: 'VISIT',
      title: ' Check-up ',
      occurrenceDate: '2026-11-20',
      notes: 'Healthy',
    });
    expect(same).toEqual(event);
    expect(await snapshot(db)).toEqual(before);

    await medical.update({ id: event.id, version: 1, title: 'Annual check-up' });
    const stale = await rejection(
      medical.update({ id: event.id, version: 1, title: 'Annual check-up' }),
    );
    expect(stale.code).toBe('CONFLICT');
    expect(currentOf(stale).version).toBe(2);
  });

  it('refuses a stale version', async () => {
    const { medical, event } = await setup();
    await medical.update({ id: event.id, version: 1, title: 'First' });
    const e = await rejection(medical.update({ id: event.id, version: 1, title: 'Second' }));
    expect(e.code).toBe('CONFLICT');
    expect(e.message).toBe(
      'This medical event was changed elsewhere. Review the latest version and try again.',
    );
    expect(currentOf(e)).toMatchObject({ title: 'First', version: 2 });
  });

  it('refuses the future date and keeps other errors', async () => {
    const { medical, event } = await setup();
    const e = await rejection(
      medical.update({ id: event.id, version: 1, title: '', occurrenceDate: '2026-11-25' }),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(fieldsOf(e)).sort()).toEqual(['occurrenceDate', 'title']);
    expect(fieldsOf(e).occurrenceDate).toEqual([FUTURE]);
  });

  it('asks before a date before birth', async () => {
    const { medical, event } = await setup('2026-01-01');
    const e = await rejection(
      medical.update({ id: event.id, version: 1, occurrenceDate: '2025-06-01' }),
    );
    expect(e.code).toBe('CONFIRMATION_REQUIRED');
    expect(e.details).toEqual({
      warnings: { occurrenceDate: ["This date is before Mochi's birth date. Save anyway?"] },
    });
    const saved = await medical.update({
      id: event.id,
      version: 1,
      occurrenceDate: '2025-06-01',
      confirmBeforeBirth: true,
    });
    expect(saved).toMatchObject({ occurrenceDate: '2025-06-01', version: 2 });
  });

  it('does not re-check an unchanged date', async () => {
    const { medical, pet, at } = await setup('2026-01-01');
    const old = await medical.create({
      petId: pet.id,
      eventType: 'GENERAL_NOTE',
      title: 'Rescue notes',
      occurrenceDate: '2025-12-01',
      confirmBeforeBirth: true,
    });
    const v2 = await medical.update({ id: old.id, version: 1, title: 'Shelter notes' });
    const v3 = await medical.update({
      id: old.id,
      version: v2.version,
      title: 'Shelter history',
      occurrenceDate: '2025-12-01',
    });
    expect(v3).toMatchObject({
      title: 'Shelter history',
      occurrenceDate: '2025-12-01',
      version: 3,
    });

    // The owner's "today" is now before the stored date (e.g. after moving west).
    const earlier = at(new Date('2025-11-01T00:00:00Z'));
    const v4 = await earlier.update({ id: old.id, version: 3, title: 'Shelter record' });
    expect(v4).toMatchObject({ title: 'Shelter record', occurrenceDate: '2025-12-01', version: 4 });
  });

  it("is not found for unknown, malformed, another owner's, or an archived pet's record", async () => {
    const { medical, pet, event, db, deps } = await setup();
    const other = await addOtherOwnerPet(db);
    const theirs = await createMedicalRepository(db, deps, other.ownerId).create({
      petId: other.petId,
      eventType: 'VISIT',
      title: 'Theirs',
      occurrenceDate: '2026-11-20',
    });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', theirs.id]) {
      const e = await rejection(medical.update({ id, version: 1, title: 'x' }));
      expect([e.code, e.message, e.details]).toEqual(['NOT_FOUND', 'Not found', null]);
    }
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T00:00:00.000Z', pet.id]),
    );
    const archived = await rejection(medical.update({ id: event.id, version: 1, title: 'x' }));
    expect(archived.code).toBe('NOT_FOUND');
  });

  it('rejects bad shapes', async () => {
    const { medical, event } = await setup();
    const e = await rejection(
      medical.update({
        id: event.id,
        title: null,
        eventType: 'X',
        petId: event.petId,
        ownerId: 'x',
        notes: 5,
        confirmBeforeBirth: 'yes',
      } as never),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e)).toEqual({
      petId: [NOT_ALLOWED],
      ownerId: [NOT_ALLOWED],
      version: [VERSION],
      eventType: [CHOOSE_EVENT_TYPE],
      title: [INVALID],
      notes: [INVALID],
      confirmBeforeBirth: [INVALID],
    });
    for (const version of [0, 1.5, '1']) {
      const bad = await rejection(medical.update({ id: event.id, version, title: 'x' } as never));
      expect(fieldsOf(bad)).toEqual({ version: [VERSION] });
    }
    const noId = await rejection(medical.update({ version: 1 } as never));
    expect(fieldsOf(noId)).toEqual({ id: [INVALID] });
  });

  it('writes nothing when refused', async () => {
    const { medical, event, db } = await setup();
    await medical.update({ id: event.id, version: 1, title: 'Annual check-up' });
    const before = await snapshot(db);
    await rejection(medical.update({ id: event.id, version: 2, title: '', notes: 'Changed' }));
    await rejection(medical.update({ id: event.id, version: 1, notes: 'Changed' }));
    expect(await snapshot(db)).toEqual(before);
  });
});

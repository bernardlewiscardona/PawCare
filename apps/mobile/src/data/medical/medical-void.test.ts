import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, REQUIRED, VERSION } from '../shape';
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
const REASON = ['Enter a reason of 1–500 characters.'];
const VOIDED = "This medical event was voided and can't be changed.";
const LATER = new Date('2026-11-24T09:30:00Z');

async function setup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const event = await data.medical.create({
    petId: pet.id,
    eventType: 'VISIT',
    title: 'Check-up',
    occurrenceDate: '2026-11-20',
  });
  const at = (now: Date) =>
    createMedicalRepository(data.db, { ...data.deps, now: () => now }, data.ownerId);
  return { ...data, pet, event, at };
}

const snapshot = (db: Database) =>
  db.read(async (c) => ({
    records: await c.all('SELECT * FROM care_records ORDER BY id'),
    medical: await c.all('SELECT * FROM medical_events ORDER BY record_id'),
    logs: await c.all('SELECT * FROM change_log ORDER BY rowid'),
  }));

describe('medical repository: void', () => {
  it('voids with a reason', async () => {
    const { medical, event, at, db } = await setup();
    const voided = await at(LATER).void({ id: event.id, version: 1, reason: ' Wrong pet ' });
    expect(voided).toEqual({
      ...event,
      status: 'VOIDED',
      voidReason: 'Wrong pet',
      voidedAt: LATER.toISOString(),
      updatedAt: LATER.toISOString(),
      version: 2,
    });
    expect(await medical.get(event.id)).toEqual(voided);
    const logs = await db.read((c) =>
      c.all<{ action: string; entity_version: number; fields: string }>(
        `SELECT action, entity_version, fields FROM change_log
         WHERE entity_type = 'care_record' ORDER BY rowid`,
      ),
    );
    expect(logs.at(-1)).toEqual({
      action: 'medical_event.voided',
      entity_version: 2,
      fields: '["status","voidReason"]',
    });
    expect(JSON.stringify(await db.read((c) => c.all('SELECT * FROM change_log')))).not.toContain(
      'Wrong pet',
    );
  });

  it('hides it from active views', async () => {
    const { medical, timeline, pet, event } = await setup();
    await medical.void({ id: event.id, version: 1, reason: 'Duplicate' });
    expect((await medical.listForPet(pet.id)).data).toEqual([]);
    expect((await timeline.list({ petId: pet.id })).data).toEqual([]);
    const shown = await timeline.list({ petId: pet.id, includeVoided: true });
    expect(shown.data.map((e) => [e.id, e.record.status])).toEqual([[event.id, 'VOIDED']]);
    expect((await medical.get(event.id)).status).toBe('VOIDED');
  });

  it('needs a reason of 1–500 characters', async () => {
    const { medical, event } = await setup();
    for (const reason of ['', '   ', 'a'.repeat(501)]) {
      const e = await rejection(medical.void({ id: event.id, version: 1, reason }));
      expect(e.code).toBe('VALIDATION_FAILED');
      expect(fieldsOf(e)).toEqual({ reason: REASON });
    }
    const missing = await rejection(medical.void({ id: event.id, version: 1 } as never));
    expect(fieldsOf(missing)).toEqual({ reason: [REQUIRED] });
    const wrongType = await rejection(
      medical.void({ id: event.id, version: 1, reason: 5 } as never),
    );
    expect(fieldsOf(wrongType)).toEqual({ reason: [INVALID] });
    const shape = await rejection(
      medical.void({ id: 7, version: 0, reason: 'x', status: 'VOIDED' } as never),
    );
    expect(fieldsOf(shape)).toEqual({ id: [INVALID], version: [VERSION], status: [NOT_ALLOWED] });
    expect((await medical.get(event.id)).status).toBe('ACTIVE');
  });

  it('refuses a stale version', async () => {
    const { medical, event } = await setup();
    await medical.update({ id: event.id, version: 1, title: 'Annual check-up' });
    const e = await rejection(medical.void({ id: event.id, version: 1, reason: 'Duplicate' }));
    expect(e.code).toBe('CONFLICT');
    expect(currentOf(e)).toMatchObject({ status: 'ACTIVE', version: 2 });
  });

  it('refuses to void twice', async () => {
    const { medical, event } = await setup();
    await medical.void({ id: event.id, version: 1, reason: 'Duplicate' });
    const e = await rejection(medical.void({ id: event.id, version: 2, reason: 'Duplicate' }));
    expect([e.code, e.message]).toEqual(['CONFLICT', VOIDED]);
    expect(currentOf(e)).toMatchObject({ status: 'VOIDED', voidReason: 'Duplicate' });
  });

  it('refuses to edit a voided record', async () => {
    const { medical, event } = await setup();
    await medical.void({ id: event.id, version: 1, reason: 'Duplicate' });
    for (const version of [2, 1]) {
      const e = await rejection(medical.update({ id: event.id, version, title: 'Fixed' }));
      expect([e.code, e.message]).toEqual(['CONFLICT', VOIDED]);
      expect(currentOf(e)).toMatchObject({ status: 'VOIDED', title: 'Check-up' });
    }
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
      const e = await rejection(medical.void({ id, version: 1, reason: 'x' }));
      expect([e.code, e.message, e.details]).toEqual(['NOT_FOUND', 'Not found', null]);
    }
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T00:00:00.000Z', pet.id]),
    );
    const archived = await rejection(medical.void({ id: event.id, version: 1, reason: 'x' }));
    expect(archived.code).toBe('NOT_FOUND');
  });

  it('writes nothing when refused', async () => {
    const { medical, event, db } = await setup();
    const before = await snapshot(db);
    await rejection(medical.void({ id: event.id, version: 1, reason: '' }));
    await rejection(medical.void({ id: event.id, version: 2, reason: 'Duplicate' }));
    expect(await snapshot(db)).toEqual(before);
  });
});

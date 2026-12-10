import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { Vaccination } from '../types';
import { createVaccineRepository } from './vaccine-repository';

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
const warningsOf = (e: DataError) => (e.details as { warnings: Record<string, string[]> }).warnings;
const currentOf = (e: DataError) => (e.details as { current: Vaccination }).current;
const VOIDED = "This vaccine was voided and can't be changed.";
const STALE = 'This vaccine was changed elsewhere. Review the latest version and try again.';
const CLOSED_DUE = 'A later vaccine closed this due date. Change that vaccine first.';
const DUE_BEFORE = "The next due date can't be before the vaccination date.";
const LATER = new Date('2026-11-24T09:30:00Z');

async function setup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const v = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
    providerName: 'Dr Reyes',
    batchLabel: 'B-1',
    nextDueOn: '2027-11-20',
  });
  const at = (now: Date) =>
    createVaccineRepository(data.db, { ...data.deps, now: () => now }, data.ownerId);
  const logs = () =>
    data.db.read((c) =>
      c.all<{ action: string; entity_id: string; entity_version: number; fields: string }>(
        'SELECT action, entity_id, entity_version, fields FROM change_log ORDER BY rowid',
      ),
    );
  return { ...data, pet, v, at, logs };
}

const dueRows = (db: Database, vaccinationId: string) =>
  db.read((c) =>
    c.all<{ id: string; due_on: string; version: number }>(
      'SELECT id, due_on, version FROM vaccine_due_items WHERE vaccination_id = ?',
      [vaccinationId],
    ),
  );

const pendingFor = (db: Database, dueId: string) =>
  db.read(
    async (c) =>
      (await c.get<{ n: number }>(
        `SELECT count(*) AS n FROM reminder_occurrences
         WHERE occurrence_key LIKE ? AND state = 'PENDING'`,
        [`vaccine-due:${dueId}:%`],
      ))!.n,
  );

describe('vaccine repository: update', () => {
  it('corrects every field', async () => {
    const t = await setup();
    const before = (await t.logs()).length;
    const updated = await t.at(LATER).update({
      id: t.v.id,
      version: 1,
      vaccineName: 'Rabies 3yr',
      administeredOn: '2026-11-19',
      providerName: null,
      batchLabel: 'B-2',
      nextDueOn: '2029-11-19',
    });
    expect(updated).toEqual({
      ...t.v,
      vaccineName: 'Rabies 3yr',
      administeredOn: '2026-11-19',
      providerName: null,
      batchLabel: 'B-2',
      nextDue: { ...t.v.nextDue!, dueOn: '2029-11-19' },
      version: 2,
      updatedAt: LATER.toISOString(),
    });
    expect(await t.vaccines.get(t.v.id)).toEqual(updated);
    expect((await t.logs()).slice(before)).toEqual([
      {
        action: 'vaccination.updated',
        entity_id: t.v.id,
        entity_version: 2,
        fields: '["vaccineName","administeredOn","providerName","batchLabel","nextDueOn"]',
      },
    ]);
    const entry = (await t.timeline.list({ petId: t.pet.id })).data.find((e) => e.id === t.v.id);
    expect(entry).toMatchObject({ date: '2026-11-19', title: 'Rabies 3yr' });
  });

  it('returns the record unchanged when nothing changed', async () => {
    const t = await setup();
    const before = (await t.logs()).length;
    const same = {
      id: t.v.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      providerName: 'Dr Reyes',
      batchLabel: 'B-1',
      nextDueOn: '2027-11-20',
    };
    expect(await t.vaccines.update({ ...same, version: 1 })).toEqual(t.v);
    expect((await t.logs()).length).toBe(before);
    const e = await rejection(t.vaccines.update({ ...same, version: 2 }));
    expect([e.code, e.message]).toEqual(['CONFLICT', STALE]);
  });

  it('keeps fields not sent', async () => {
    const t = await setup();
    const updated = await t.vaccines.update({ id: t.v.id, version: 1, batchLabel: 'B-2' });
    expect(updated).toMatchObject({
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      providerName: 'Dr Reyes',
      batchLabel: 'B-2',
      nextDue: { dueOn: '2027-11-20' },
    });
  });

  it('applies the field rules together', async () => {
    const t = await setup();
    const e = await rejection(
      t.vaccines.update({
        id: t.v.id,
        version: 1,
        vaccineName: ' ',
        administeredOn: '2026-11-25',
        nextDueOn: '2026-01-01',
      }),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(fieldsOf(e)).sort()).toEqual(['administeredOn', 'vaccineName']);
  });

  it('checks the due date against a new administration date', async () => {
    const t = await setup();
    const future = await rejection(
      t.vaccines.update({ id: t.v.id, version: 1, administeredOn: '2027-12-01' }),
    );
    expect(fieldsOf(future)).toEqual({
      administeredOn: ["The vaccination date can't be in the future."],
    });
    const w = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'DHPP',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-11-21',
    });
    const e = await rejection(
      t.vaccines.update({ id: w.id, version: 1, administeredOn: '2026-11-22' }),
    );
    expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { administeredOn: [DUE_BEFORE] }]);
  });

  it('adds, moves and clears the next due date', async () => {
    const t = await setup();
    const w = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FeLV',
      administeredOn: '2026-11-10',
    });
    const added = await t.vaccines.update({ id: w.id, version: 1, nextDueOn: '2027-11-10' });
    expect(added.nextDue).toMatchObject({ dueOn: '2027-11-10', fulfilledByVaccinationId: null });
    const dueId = added.nextDue!.id;

    const moved = await t.vaccines.update({ id: w.id, version: 2, nextDueOn: '2027-12-01' });
    expect(moved.nextDue).toMatchObject({ id: dueId, dueOn: '2027-12-01' });
    expect(await dueRows(t.db, w.id)).toEqual([{ id: dueId, due_on: '2027-12-01', version: 2 }]);

    const cleared = await t.vaccines.update({ id: w.id, version: 3, nextDueOn: null });
    expect(cleared.nextDue).toBeNull();
    expect(cleared.version).toBe(4);
    expect(await dueRows(t.db, w.id)).toEqual([]);
  });

  it('clearing the next due date drops its reminder', async () => {
    const t = await setup();
    const dueId = t.v.nextDue!.id;
    await t.vaccines.update({ id: t.v.id, version: 1, nextDueOn: '2026-12-20' });
    await t.reminders.reconcile();
    expect(await pendingFor(t.db, dueId)).toBe(1);
    await t.vaccines.update({ id: t.v.id, version: 2, nextDueOn: null });
    await t.reminders.reconcile();
    expect(await pendingFor(t.db, dueId)).toBe(0);
  });

  it('refuses changing or clearing a due date a later vaccine closed', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-22',
      fulfillsDueItemId: t.v.nextDue!.id,
    });
    for (const nextDueOn of ['2028-01-01', null]) {
      const e = await rejection(t.vaccines.update({ id: t.v.id, version: 1, nextDueOn }));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { nextDueOn: [CLOSED_DUE] }]);
    }
    const same = await t.vaccines.update({ id: t.v.id, version: 1, nextDueOn: '2027-11-20' });
    expect(same.version).toBe(1);
  });

  it('warns about a same-day vaccine of the same name', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies 3yr',
      administeredOn: '2026-11-19',
    });
    const change = {
      id: t.v.id,
      version: 1,
      vaccineName: 'Rabies 3yr',
      administeredOn: '2026-11-19',
    };
    const e = await rejection(t.vaccines.update(change));
    expect([e.code, warningsOf(e)]).toEqual([
      'CONFIRMATION_REQUIRED',
      { vaccineName: ['You already recorded Rabies 3yr for Mochi on this date. Save anyway?'] },
    ]);
    const saved = await t.vaccines.update({ ...change, confirmSimilar: true });
    expect(saved).toMatchObject({ vaccineName: 'Rabies 3yr', version: 2 });
  });

  it("doesn't warn about itself", async () => {
    const t = await setup();
    const saved = await t.vaccines.update({ id: t.v.id, version: 1, vaccineName: 'rabies' });
    expect(saved).toMatchObject({ vaccineName: 'rabies', version: 2 });
  });

  it('warns about a date before birth only when the date changes', async () => {
    const t = await setup();
    const change = { id: t.v.id, version: 1, administeredOn: '2019-01-01' };
    const e = await rejection(t.vaccines.update(change));
    expect([e.code, warningsOf(e)]).toEqual([
      'CONFIRMATION_REQUIRED',
      { administeredOn: ["This date is before Mochi's birth date. Save anyway?"] },
    ]);
    await t.vaccines.update({ ...change, confirmBeforeBirth: true });
    const later = await t.vaccines.update({ id: t.v.id, version: 2, batchLabel: 'B-9' });
    expect(later).toMatchObject({ administeredOn: '2019-01-01', batchLabel: 'B-9', version: 3 });
  });

  it('refuses a voided, stale, unknown or archived-pet vaccine', async () => {
    const t = await setup();
    const stale = await rejection(t.vaccines.update({ id: t.v.id, version: 2, batchLabel: 'x' }));
    expect([stale.code, stale.message]).toEqual(['CONFLICT', STALE]);
    expect(currentOf(stale)).toEqual(t.v);

    const other = await addOtherOwnerPet(t.db);
    const theirs = await createVaccineRepository(t.db, t.deps, other.ownerId).create({
      petId: other.petId,
      vaccineName: 'Theirs',
      administeredOn: '2026-11-20',
    });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', theirs.id]) {
      const e = await rejection(t.vaccines.update({ id, version: 1, batchLabel: 'x' }));
      expect([e.code, e.message, e.details]).toEqual(['NOT_FOUND', 'Not found', null]);
    }

    await t.vaccines.void({ id: t.v.id, version: 1, reason: 'Wrong pet' });
    const voided = await rejection(t.vaccines.update({ id: t.v.id, version: 2, batchLabel: 'x' }));
    expect([voided.code, voided.message]).toEqual(['CONFLICT', VOIDED]);
    expect(currentOf(voided)).toMatchObject({ status: 'VOIDED' });

    const w = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'DHPP',
      administeredOn: '2026-11-20',
    });
    await t.db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T00:00:00.000Z', t.pet.id]),
    );
    const archived = await rejection(t.vaccines.update({ id: w.id, version: 1, batchLabel: 'x' }));
    expect(archived.code).toBe('NOT_FOUND');
  });

  it('refuses a bad shape', async () => {
    const t = await setup();
    const base = { id: t.v.id, version: 1 };
    const cases: [unknown, Record<string, string[]>][] = [
      [{ ...base, petId: t.pet.id }, { petId: [NOT_ALLOWED] }],
      [{ ...base, vaccineName: null }, { vaccineName: [INVALID] }],
      [{ ...base, nextDueOn: 5 }, { nextDueOn: [INVALID] }],
      [{ ...base, fulfillsDueItemId: 5 }, { fulfillsDueItemId: [INVALID] }],
      [{ ...base, confirmSimilar: 'yes' }, { confirmSimilar: [INVALID] }],
    ];
    for (const [input, fields] of cases) {
      const e = await rejection(t.vaccines.update(input as never));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', fields]);
    }
  });
});

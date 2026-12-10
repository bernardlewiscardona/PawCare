import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, REQUIRED, VERSION } from '../shape';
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
const currentOf = (e: DataError) => (e.details as { current: Vaccination }).current;
const REASON = ['Enter a reason of 1–500 characters.'];
const VOIDED = "This vaccine was voided and can't be changed.";
const STALE = 'This vaccine was changed elsewhere. Review the latest version and try again.';
const LATER = new Date('2026-11-24T09:30:00Z');

async function setup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const first = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2025-11-01',
    nextDueOn: '2026-11-01',
  });
  const dueId = first.nextDue!.id;
  const later = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
    fulfillsDueItemId: dueId,
  });
  const at = (now: Date) =>
    createVaccineRepository(data.db, { ...data.deps, now: () => now }, data.ownerId);
  const logs = () =>
    data.db.read((c) =>
      c.all<{ action: string; entity_id: string; entity_version: number; fields: string }>(
        'SELECT action, entity_id, entity_version, fields FROM change_log ORDER BY rowid',
      ),
    );
  return { ...data, pet, first, dueId, later, at, logs };
}

const snapshot = (db: Database) =>
  db.read(async (c) => ({
    records: await c.all('SELECT * FROM care_records ORDER BY id'),
    due: await c.all('SELECT * FROM vaccine_due_items ORDER BY id'),
    logs: await c.all('SELECT * FROM change_log ORDER BY rowid'),
  }));

const pendingFor = (db: Database, dueId: string) =>
  db.read(
    async (c) =>
      (await c.get<{ n: number }>(
        `SELECT count(*) AS n FROM reminder_occurrences
         WHERE occurrence_key LIKE ? AND state = 'PENDING'`,
        [`vaccine-due:${dueId}:%`],
      ))!.n,
  );

describe('vaccine repository: void', () => {
  it('voids with a reason', async () => {
    const t = await setup();
    const before = (await t.logs()).length;
    const voided = await t.at(LATER).void({ id: t.later.id, version: 1, reason: ' Wrong pet ' });
    expect(voided).toEqual({
      ...t.later,
      fulfills: null,
      status: 'VOIDED',
      voidReason: 'Wrong pet',
      voidedAt: LATER.toISOString(),
      updatedAt: LATER.toISOString(),
      version: 2,
    });
    expect(await t.vaccines.get(t.later.id)).toEqual(voided);
    const added = (await t.logs()).slice(before);
    expect(added.filter((l) => l.action === 'vaccination.voided')).toEqual([
      {
        action: 'vaccination.voided',
        entity_id: t.later.id,
        entity_version: 2,
        fields: '["status","voidReason"]',
      },
    ]);
  });

  it('reopens the due date it closed', async () => {
    const t = await setup();
    const before = (await t.logs()).length;
    await t.vaccines.void({ id: t.later.id, version: 1, reason: 'Entered twice' });
    expect((await t.vaccines.get(t.first.id)).nextDue).toEqual({
      id: t.dueId,
      dueOn: '2026-11-01',
      overdue: true,
      fulfilledByVaccinationId: null,
    });
    expect((await t.vaccines.listOpenDueItems(t.pet.id)).map((d) => d.id)).toEqual([t.dueId]);
    const due = (await t.careDue.list({ petId: t.pet.id })).data;
    expect(due).toContainEqual(
      expect.objectContaining({ kind: 'VACCINE_DUE', id: t.dueId, group: 'OVERDUE' }),
    );
    const reopened = (await t.logs())
      .slice(before)
      .filter((l) => l.action !== 'vaccination.voided');
    expect(reopened).toEqual([
      {
        action: 'vaccination.due_reopened',
        entity_id: t.first.id,
        entity_version: 1,
        fields: '["nextDue"]',
      },
    ]);
  });

  it("keeps a later vaccine's closure of its own due date", async () => {
    const t = await setup();
    await t.vaccines.void({ id: t.first.id, version: 1, reason: 'Wrong pet' });
    expect((await t.vaccines.get(t.later.id)).fulfills).toEqual({
      dueItemId: t.dueId,
      vaccinationId: t.first.id,
      dueOn: '2026-11-01',
    });
  });

  it('its own due date leaves Care Due, the picker and reminders', async () => {
    const t = await setup();
    const v = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'DHPP',
      administeredOn: '2026-11-10',
      nextDueOn: '2026-12-20',
    });
    const ownDue = v.nextDue!.id;
    await t.reminders.reconcile();
    expect(await pendingFor(t.db, ownDue)).toBe(1);

    await t.vaccines.void({ id: v.id, version: 1, reason: 'Wrong pet' });
    expect((await t.vaccines.listOpenDueItems(t.pet.id)).map((d) => d.id)).not.toContain(ownDue);
    expect((await t.careDue.list({ petId: t.pet.id })).data.map((d) => d.id)).not.toContain(ownDue);
    await t.reminders.reconcile();
    expect(await pendingFor(t.db, ownDue)).toBe(0);
  });

  it('refuses a reason that is empty or over 500 characters', async () => {
    const t = await setup();
    const before = await snapshot(t.db);
    for (const reason of ['  ', 'x'.repeat(501)]) {
      const e = await rejection(t.vaccines.void({ id: t.later.id, version: 1, reason }));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { reason: REASON }]);
    }
    expect(await snapshot(t.db)).toEqual(before);
  });

  it('refuses a voided or stale vaccine with the current record', async () => {
    const t = await setup();
    const stale = await rejection(t.vaccines.void({ id: t.later.id, version: 2, reason: 'x' }));
    expect([stale.code, stale.message]).toEqual(['CONFLICT', STALE]);
    expect(currentOf(stale)).toEqual(t.later);

    await t.vaccines.void({ id: t.later.id, version: 1, reason: 'Entered twice' });
    const before = await snapshot(t.db);
    for (const version of [1, 2]) {
      const e = await rejection(t.vaccines.void({ id: t.later.id, version, reason: 'Again' }));
      expect([e.code, e.message]).toEqual(['CONFLICT', VOIDED]);
      expect(currentOf(e)).toMatchObject({ status: 'VOIDED', voidReason: 'Entered twice' });
    }
    expect(await snapshot(t.db)).toEqual(before);
  });

  it("hides another owner's, unknown, malformed and archived-pet vaccines", async () => {
    const t = await setup();
    const other = await addOtherOwnerPet(t.db);
    const theirs = await createVaccineRepository(t.db, t.deps, other.ownerId).create({
      petId: other.petId,
      vaccineName: 'Theirs',
      administeredOn: '2026-11-20',
    });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', theirs.id]) {
      const e = await rejection(t.vaccines.void({ id, version: 1, reason: 'x' }));
      expect([e.code, e.message, e.details]).toEqual(['NOT_FOUND', 'Not found', null]);
    }
    await t.db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T00:00:00.000Z', t.pet.id]),
    );
    const archived = await rejection(t.vaccines.void({ id: t.later.id, version: 1, reason: 'x' }));
    expect(archived.code).toBe('NOT_FOUND');
  });

  it('refuses a bad shape', async () => {
    const t = await setup();
    const cases: [unknown, Record<string, string[]>][] = [
      [{ id: t.later.id, version: 1 }, { reason: [REQUIRED] }],
      [{ id: t.later.id, version: 1, reason: 5 }, { reason: [INVALID] }],
      [{ id: t.later.id, version: 1, reason: 'x', extra: 1 }, { extra: [NOT_ALLOWED] }],
      [{ id: t.later.id, reason: 'x' }, { version: [VERSION] }],
    ];
    for (const [input, fields] of cases) {
      const e = await rejection(t.vaccines.void(input as never));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', fields]);
    }
  });
});

describe('vaccine repository: list voided', () => {
  it('lists voided vaccines only when asked', async () => {
    const t = await setup();
    await t.vaccines.void({ id: t.later.id, version: 1, reason: 'Entered twice' });
    expect((await t.vaccines.listForPet(t.pet.id)).data.map((v) => v.id)).toEqual([t.first.id]);
    const all = await t.vaccines.listForPet(t.pet.id, { includeVoided: true });
    expect(all.data.map((v) => [v.id, v.status])).toEqual([
      [t.later.id, 'VOIDED'],
      [t.first.id, 'ACTIVE'],
    ]);
    const page = await t.vaccines.listForPet(t.pet.id, { cursor: t.later.id });
    expect(page.data.map((v) => v.id)).toEqual([t.first.id]);
    const e = await rejection(
      t.vaccines.listForPet(t.pet.id, { includeVoided: 'yes' as unknown as boolean }),
    );
    expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { includeVoided: [INVALID] }]);
  });
});

describe('vaccine repository: a voided due date', () => {
  it('is never Overdue', async () => {
    const t = await setup();
    const v = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'DHPP',
      administeredOn: '2025-11-10',
      nextDueOn: '2026-11-10',
    });
    expect(v.nextDue?.overdue).toBe(true);
    const voided = await t.vaccines.void({ id: v.id, version: 1, reason: 'Wrong pet' });
    expect(voided.nextDue).toMatchObject({ dueOn: '2026-11-10', overdue: false });
    expect((await t.vaccines.get(v.id)).nextDue?.overdue).toBe(false);
  });
});

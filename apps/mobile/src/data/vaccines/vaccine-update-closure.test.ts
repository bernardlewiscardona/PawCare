import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { openReadyTestData } from '../testing/test-data';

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
const ALREADY_CLOSED = 'This due date is already closed. Choose another one.';
const NOT_BEFORE = 'Choose a due date from a vaccine given on or before this one.';
const OWN_DUE = "A vaccine can't close its own due date.";
const CLOSES_LATER =
  'This vaccine closes the due date of a vaccine given later. Change the date or which due date it closes.';
const CLOSED_BY_EARLIER =
  "A later vaccine closed this vaccine's due date. Choose a date on or before it.";

async function setup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const a = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2025-11-01',
    nextDueOn: '2026-11-01',
  });
  const b = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'DHPP',
    administeredOn: '2025-12-01',
    nextDueOn: '2026-12-01',
  });
  const aDue = a.nextDue!.id;
  const bDue = b.nextDue!.id;
  const v = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
    fulfillsDueItemId: aDue,
  });
  const logs = () =>
    data.db.read((c) =>
      c.all<{ action: string; entity_id: string; entity_version: number; fields: string }>(
        'SELECT action, entity_id, entity_version, fields FROM change_log ORDER BY rowid',
      ),
    );
  return { ...data, pet, a, b, aDue, bDue, v, logs };
}

const snapshot = (db: Database) =>
  db.read(async (c) => ({
    records: await c.all('SELECT * FROM care_records ORDER BY id'),
    vaccinations: await c.all('SELECT * FROM vaccinations ORDER BY record_id'),
    due: await c.all('SELECT * FROM vaccine_due_items ORDER BY id'),
    logs: await c.all('SELECT * FROM change_log ORDER BY rowid'),
  }));

describe('vaccine repository: update which due date it closes', () => {
  it('reopens the due date with null', async () => {
    const t = await setup();
    const before = (await t.logs()).length;
    const updated = await t.vaccines.update({ id: t.v.id, version: 1, fulfillsDueItemId: null });
    expect(updated).toMatchObject({ fulfills: null, version: 2 });
    expect((await t.vaccines.get(t.a.id)).nextDue).toMatchObject({
      fulfilledByVaccinationId: null,
      overdue: true,
    });
    expect((await t.logs()).slice(before)).toEqual([
      {
        action: 'vaccination.due_reopened',
        entity_id: t.a.id,
        entity_version: 1,
        fields: '["nextDue"]',
      },
      {
        action: 'vaccination.updated',
        entity_id: t.v.id,
        entity_version: 2,
        fields: '["fulfillsDueItemId"]',
      },
    ]);
  });

  it('moves the closure to another due date', async () => {
    const t = await setup();
    const before = (await t.logs()).length;
    const updated = await t.vaccines.update({ id: t.v.id, version: 1, fulfillsDueItemId: t.bDue });
    expect(updated.fulfills).toEqual({
      dueItemId: t.bDue,
      vaccinationId: t.b.id,
      dueOn: '2026-12-01',
    });
    expect((await t.vaccines.get(t.a.id)).nextDue?.fulfilledByVaccinationId).toBeNull();
    expect((await t.vaccines.get(t.b.id)).nextDue?.fulfilledByVaccinationId).toBe(t.v.id);
    expect((await t.logs()).slice(before).map((l) => [l.action, l.entity_id])).toEqual([
      ['vaccination.due_reopened', t.a.id],
      ['vaccination.due_fulfilled', t.b.id],
      ['vaccination.updated', t.v.id],
    ]);
  });

  it('closes a due date when it closed none', async () => {
    const t = await setup();
    const w = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'DHPP',
      administeredOn: '2026-11-21',
    });
    const updated = await t.vaccines.update({ id: w.id, version: 1, fulfillsDueItemId: t.bDue });
    expect(updated.fulfills).toMatchObject({ dueItemId: t.bDue, vaccinationId: t.b.id });
  });

  it('sending the same closure is no change', async () => {
    const t = await setup();
    const before = await snapshot(t.db);
    const same = await t.vaccines.update({ id: t.v.id, version: 1, fulfillsDueItemId: t.aDue });
    expect(same.version).toBe(1);
    expect(await snapshot(t.db)).toEqual(before);
  });

  it("applies VC-04's checks", async () => {
    const t = await setup();
    const w = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FeLV',
      administeredOn: '2026-11-21',
    });
    const closed = await rejection(
      t.vaccines.update({ id: w.id, version: 1, fulfillsDueItemId: t.aDue }),
    );
    expect(fieldsOf(closed)).toEqual({ fulfillsDueItemId: [ALREADY_CLOSED] });

    const c = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Lepto',
      administeredOn: '2026-11-22',
      nextDueOn: '2027-11-22',
    });
    const after = await rejection(
      t.vaccines.update({ id: t.v.id, version: 1, fulfillsDueItemId: c.nextDue!.id }),
    );
    expect(fieldsOf(after)).toEqual({ fulfillsDueItemId: [NOT_BEFORE] });

    const kiki = await t.pets.create({ name: 'Kiki', species: 'DOG' });
    const hers = await t.vaccines.create({
      petId: kiki.id,
      vaccineName: 'Rabies',
      administeredOn: '2025-11-01',
      nextDueOn: '2026-11-01',
    });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', hers.nextDue!.id]) {
      const e = await rejection(
        t.vaccines.update({ id: t.v.id, version: 1, fulfillsDueItemId: id }),
      );
      expect(e.code).toBe('NOT_FOUND');
    }
    await t.vaccines.void({ id: t.b.id, version: 1, reason: 'Wrong pet' });
    const voided = await rejection(
      t.vaccines.update({ id: t.v.id, version: 1, fulfillsDueItemId: t.bDue }),
    );
    expect(voided.code).toBe('NOT_FOUND');
  });

  it('refuses its own due date', async () => {
    const t = await setup();
    const w = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Bordetella',
      administeredOn: '2026-11-10',
      nextDueOn: '2027-11-10',
    });
    const before = await snapshot(t.db);
    const e = await rejection(
      t.vaccines.update({ id: w.id, version: 1, fulfillsDueItemId: w.nextDue!.id }),
    );
    expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { fulfillsDueItemId: [OWN_DUE] }]);
    expect(await snapshot(t.db)).toEqual(before);
  });

  it('refuses a date before the due date it closes', async () => {
    const t = await setup();
    const e = await rejection(
      t.vaccines.update({ id: t.v.id, version: 1, administeredOn: '2025-10-01' }),
    );
    expect([e.code, fieldsOf(e)]).toEqual([
      'VALIDATION_FAILED',
      { administeredOn: [CLOSES_LATER] },
    ]);
  });

  it('checks a new closure against the new date', async () => {
    const t = await setup();
    const e = await rejection(
      t.vaccines.update({
        id: t.v.id,
        version: 1,
        administeredOn: '2025-10-01',
        fulfillsDueItemId: t.bDue,
      }),
    );
    expect(fieldsOf(e)).toEqual({ fulfillsDueItemId: [NOT_BEFORE] });
    const saved = await t.vaccines.update({
      id: t.v.id,
      version: 1,
      administeredOn: '2025-10-01',
      fulfillsDueItemId: null,
    });
    expect(saved).toMatchObject({ administeredOn: '2025-10-01', fulfills: null, version: 2 });
  });

  it('refuses a date after the vaccine that closed its due date', async () => {
    const t = await setup();
    // An early booster: `boost` closes `first`'s due date before it falls due.
    const first = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FeLV',
      administeredOn: '2025-11-01',
      nextDueOn: '2027-01-01',
    });
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FeLV',
      administeredOn: '2026-11-20',
      fulfillsDueItemId: first.nextDue!.id,
    });
    const e = await rejection(
      t.vaccines.update({ id: first.id, version: 1, administeredOn: '2026-11-21' }),
    );
    expect([e.code, fieldsOf(e)]).toEqual([
      'VALIDATION_FAILED',
      { administeredOn: [CLOSED_BY_EARLIER] },
    ]);
    const sameDay = await t.vaccines.update({
      id: first.id,
      version: 1,
      administeredOn: '2026-11-20',
      confirmSimilar: true,
    });
    expect(sameDay).toMatchObject({ administeredOn: '2026-11-20', version: 2 });
  });

  it('rolls back everything when a step fails', async () => {
    const t = await setup();
    const before = await snapshot(t.db);
    await rejection(
      t.vaccines.update({
        id: t.v.id,
        version: 1,
        administeredOn: '2026-11-25',
        fulfillsDueItemId: t.bDue,
      }),
    );
    expect(await snapshot(t.db)).toEqual(before);
  });
});

describe('vaccine repository: closure loops', () => {
  const LOOP = "These vaccines would close each other's due dates. Choose another one.";

  it('refuses two vaccines closing each other', async () => {
    const t = await setup();
    const a = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FeLV',
      administeredOn: '2026-11-01',
      nextDueOn: '2027-11-01',
    });
    const b = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FeLV booster',
      administeredOn: '2026-11-01',
      nextDueOn: '2027-11-01',
      fulfillsDueItemId: a.nextDue!.id,
    });
    const before = await snapshot(t.db);
    const e = await rejection(
      t.vaccines.update({ id: a.id, version: 1, fulfillsDueItemId: b.nextDue!.id }),
    );
    expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { fulfillsDueItemId: [LOOP] }]);
    expect(await snapshot(t.db)).toEqual(before);
  });

  it('refuses a loop through a third vaccine', async () => {
    const t = await setup();
    const day = '2026-11-01';
    const a = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'A',
      administeredOn: day,
      nextDueOn: '2027-11-01',
    });
    const b = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'B',
      administeredOn: day,
      nextDueOn: '2027-11-01',
      fulfillsDueItemId: a.nextDue!.id,
    });
    const c = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'C',
      administeredOn: day,
      nextDueOn: '2027-11-01',
      fulfillsDueItemId: b.nextDue!.id,
    });
    const e = await rejection(
      t.vaccines.update({ id: a.id, version: 1, fulfillsDueItemId: c.nextDue!.id }),
    );
    expect(fieldsOf(e)).toEqual({ fulfillsDueItemId: [LOOP] });
  });
});

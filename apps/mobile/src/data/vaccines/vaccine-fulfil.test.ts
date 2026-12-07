import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreateVaccinationInput } from '../types';
import { createVaccineRepository } from './vaccine-repository';

const ALREADY_CLOSED = 'This due date is already closed. Choose another one.';
const NOT_BEFORE = 'Choose a due date from a vaccine given on or before this one.';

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

async function setup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  // The first vaccine is recorded earlier, so closing its item gives a new `updated_at`.
  const earlier = createVaccineRepository(
    data.db,
    { ...data.deps, now: () => new Date('2026-11-01T00:00:00Z') },
    data.ownerId,
  );
  const first = await earlier.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2025-11-01',
    nextDueOn: '2026-11-01',
  });
  const dueId = first.nextDue!.id;
  const rows = (db: Database) =>
    db.read(
      async (c) =>
        (await c.get<{
          records: number;
          vaccinations: number;
          due: number;
          fulfilled: string | null;
        }>(
          `SELECT (SELECT count(*) FROM care_records) AS records,
                (SELECT count(*) FROM vaccinations) AS vaccinations,
                (SELECT count(*) FROM vaccine_due_items) AS due,
                (SELECT fulfilled_by_vaccination_id FROM vaccine_due_items WHERE id = ?) AS fulfilled`,
          [dueId],
        ))!,
    );
  const close = (extra: Partial<CreateVaccinationInput> = {}) =>
    data.vaccines.create({
      petId: pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      fulfillsDueItemId: dueId,
      ...extra,
    });
  return { ...data, pet, first, dueId, rows, close };
}

describe('closing a due item when recording a vaccine', () => {
  it('closes the item and reports both sides', async () => {
    const t = await setup();
    const v = await t.close();
    expect(v.fulfills).toEqual({
      dueItemId: t.dueId,
      vaccinationId: t.first.id,
      dueOn: '2026-11-01',
    });
    expect((await t.vaccines.get(t.first.id)).nextDue).toEqual({
      id: t.dueId,
      dueOn: '2026-11-01',
      overdue: false,
      fulfilledByVaccinationId: v.id,
    });
    expect((await t.vaccines.get(v.id)).fulfills).toEqual(v.fulfills);
    const row = await t.db.read((c) =>
      c.get<{ version: number; updated_at: string }>(
        'SELECT version, updated_at FROM vaccine_due_items WHERE id = ?',
        [t.dueId],
      ),
    );
    expect(row).toEqual({ version: 2, updated_at: '2026-11-24T08:00:00.000Z' });
  });

  it('lists the closed item as fulfilled in the pet list', async () => {
    const t = await setup();
    const v = await t.close();
    const page = await t.vaccines.listForPet(t.pet.id);
    const first = page.data.find((x) => x.id === t.first.id)!;
    expect(first.nextDue!.fulfilledByVaccinationId).toBe(v.id);
    expect(page.data.find((x) => x.id === v.id)!.fulfills!.vaccinationId).toBe(t.first.id);
  });

  it('opens its own item alongside when it has a next due date', async () => {
    const t = await setup();
    const v = await t.close({ nextDueOn: '2027-11-20' });
    expect(v.nextDue).toMatchObject({ dueOn: '2027-11-20', fulfilledByVaccinationId: null });
    expect(v.fulfills).not.toBeNull();
  });

  it('closes nothing on the same name alone', async () => {
    const t = await setup();
    const second = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
    });
    expect(second.fulfills).toBeNull();
    expect((await t.vaccines.get(t.first.id)).nextDue!.fulfilledByVaccinationId).toBeNull();
  });

  it('lets a different vaccine close it, and a future due date be closed early', async () => {
    const t = await setup();
    const future = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'DHPP',
      administeredOn: '2026-11-01',
      nextDueOn: '2027-03-01',
    });
    const v = await t.close({ vaccineName: 'DHPP', administeredOn: '2026-11-20' });
    expect(v.fulfills!.dueItemId).toBe(t.dueId);
    const early = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FVRCP',
      administeredOn: '2026-11-22',
      fulfillsDueItemId: future.nextDue!.id,
    });
    expect(early.fulfills).toMatchObject({ dueOn: '2027-03-01' });
  });

  it('allows the same administration date as the source, rejects an earlier one', async () => {
    const t = await setup();
    const same = await t.close({ vaccineName: 'DHPP', administeredOn: '2025-11-01' });
    expect(same.fulfills!.vaccinationId).toBe(t.first.id);

    const u = await setup();
    const baseline = await u.rows(u.db);
    const before = await rejection(u.close({ administeredOn: '2025-10-31' }));
    expect(before.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(before).fulfillsDueItemId).toEqual([NOT_BEFORE]);
    expect(await u.rows(u.db)).toEqual(baseline);
  });

  it('rejects an item that is already closed, leaving everything unchanged', async () => {
    const t = await setup();
    const v = await t.close();
    const before = await t.rows(t.db);
    const e = await rejection(t.close({ administeredOn: '2026-11-21' }));
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e).fulfillsDueItemId).toEqual([ALREADY_CLOSED]);
    expect(await t.rows(t.db)).toEqual(before);
    expect(before.fulfilled).toBe(v.id);
  });

  it('answers NOT_FOUND for another pet, another owner, an unknown id or a voided source', async () => {
    const t = await setup();
    const otherPet = await t.pets.create({ name: 'Pip', species: 'DOG' });
    const wrongPet = await rejection(
      t.vaccines.create({
        petId: otherPet.id,
        vaccineName: 'Rabies',
        administeredOn: '2026-11-20',
        fulfillsDueItemId: t.dueId,
      }),
    );
    expect(wrongPet.code).toBe('NOT_FOUND');

    const other = await addOtherOwnerPet(t.db);
    const foreignDue = '01900000-0000-7000-8000-0000000000d1';
    const foreignVacc = '01900000-0000-7000-8000-0000000000d2';
    const at = '2026-11-24T00:00:00.000Z';
    await t.db.write(['care_records', 'vaccinations', 'vaccine_due_items'], async (c) => {
      await c.run(
        `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
         VALUES (?, ?, ?, 'VACCINE', '2026-01-01', ?, ?)`,
        [foreignVacc, other.ownerId, other.petId, at, at],
      );
      await c.run(
        `INSERT INTO vaccinations (record_id, owner_id, pet_id, vaccine_name, administered_on)
         VALUES (?, ?, ?, 'Rabies', '2026-01-01')`,
        [foreignVacc, other.ownerId, other.petId],
      );
      await c.run(
        `INSERT INTO vaccine_due_items (id, owner_id, pet_id, vaccination_id, due_on, created_at, updated_at)
         VALUES (?, ?, ?, ?, '2027-01-01', ?, ?)`,
        [foreignDue, other.ownerId, other.petId, foreignVacc, at, at],
      );
    });
    const baseline = await t.rows(t.db);
    for (const id of [foreignDue, '01900000-0000-7000-8000-0000000000ff']) {
      const e = await rejection(t.close({ fulfillsDueItemId: id }));
      expect(e.code).toBe('NOT_FOUND');
    }

    await t.db.write(['care_records'], (c) =>
      c.run(
        "UPDATE care_records SET status = 'VOIDED', void_reason = 'x', voided_at = ? WHERE id = ?",
        ['2026-11-24T09:00:00.000Z', t.first.id],
      ),
    );
    expect((await rejection(t.close())).code).toBe('NOT_FOUND');

    const after = await t.rows(t.db);
    expect(after).toEqual(baseline);
  });

  it('rejects a non-string fulfillsDueItemId, and answers NOT_FOUND for a malformed one', async () => {
    const t = await setup();
    const baseline = await t.rows(t.db);
    const e = await rejection(t.close({ fulfillsDueItemId: 42 as never }));
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e).fulfillsDueItemId).toEqual([INVALID]);
    const malformed = await rejection(t.close({ fulfillsDueItemId: 'not-a-uuid' }));
    expect(malformed.code).toBe('NOT_FOUND');
    expect(await t.rows(t.db)).toEqual(baseline);
  });

  it('leaves everything unchanged when a write fails after the vaccination is inserted', async () => {
    const t = await setup();
    const counts = () =>
      t.db.read(
        async (c) => (await c.get<{ log: number }>('SELECT count(*) AS log FROM change_log'))!.log,
      );
    const baseline = await t.rows(t.db);
    const logBefore = await counts();
    // The same id every time: the record, then two change_log rows, so the second one collides
    // after the vaccination and the due item update have been written.
    const failing = createVaccineRepository(
      t.db,
      { ...t.deps, newId: () => '01900000-0000-7000-8000-0000000000aa' },
      t.ownerId,
    );
    await expect(
      failing.create({
        petId: t.pet.id,
        vaccineName: 'Rabies',
        administeredOn: '2026-11-20',
        fulfillsDueItemId: t.dueId,
      }),
    ).rejects.toThrow();
    expect(await t.rows(t.db)).toEqual(baseline);
    expect(await counts()).toBe(logBefore);
  });

  it('asks before saving a same-day duplicate, and closes only once confirmed', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
    });
    const baseline = await t.rows(t.db);
    const e = await rejection(t.close());
    expect(e.code).toBe('CONFIRMATION_REQUIRED');
    expect(await t.rows(t.db)).toEqual(baseline);
    const v = await t.close({ confirmSimilar: true });
    expect((await t.rows(t.db)).fulfilled).toBe(v.id);
  });

  it('writes the change log entries', async () => {
    const t = await setup();
    const v = await t.close();
    const log = await t.db.read((c) =>
      c.all<{ entity_id: string; entity_version: number; action: string; fields: string }>(
        `SELECT entity_id, entity_version, action, fields FROM change_log
          WHERE action IN ('vaccination.created', 'vaccination.due_fulfilled')
          ORDER BY rowid`,
      ),
    );
    const created = log.find((r) => r.entity_id === v.id)!;
    expect(JSON.parse(created.fields)).toContain('fulfillsDueItemId');
    const fulfilled = log.filter((r) => r.action === 'vaccination.due_fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]).toMatchObject({
      entity_id: t.first.id,
      entity_version: t.first.version,
    });
    expect(JSON.parse(fulfilled[0].fields)).toEqual(['nextDue']);
  });

  it('cancels the closed item reminder on the next pass and creates none', async () => {
    const t = await setup();
    const src = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Bordetella',
      administeredOn: '2025-12-20',
      nextDueOn: '2026-12-20',
    });
    const states = () =>
      t.db.read((c) =>
        c.all<{ state: string }>(
          `SELECT o.state FROM reminder_occurrences o
             JOIN reminder_schedules s ON s.id = o.schedule_id
            WHERE s.care_record_id = ?`,
          [src.id],
        ),
      );
    await t.reminders.reconcile();
    expect((await states()).map((s) => s.state)).toEqual(['PENDING']);
    await t.close({ fulfillsDueItemId: src.nextDue!.id, vaccineName: 'Bordetella' });
    await t.reminders.reconcile();
    const after = (await states()).map((s) => s.state);
    expect(after).toEqual(['CANCELED']);
  });
});

describe('vaccines.listOpenDueItems', () => {
  it('lists open items of active vaccinations, ordered, with overdue worked out', async () => {
    const t = await setup();
    const far = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Far',
      administeredOn: '2026-11-10',
      nextDueOn: '2027-06-01',
    });
    const today = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Today',
      administeredOn: '2026-11-10',
      nextDueOn: '2026-11-24',
    });
    const closed = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Closed',
      administeredOn: '2026-11-10',
      nextDueOn: '2026-12-01',
    });
    await t.close({ fulfillsDueItemId: closed.nextDue!.id, vaccineName: 'Z' });
    const voided = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Voided',
      administeredOn: '2026-11-10',
      nextDueOn: '2026-12-05',
    });
    await t.db.write(['care_records'], (c) =>
      c.run(
        "UPDATE care_records SET status = 'VOIDED', void_reason = 'x', voided_at = ? WHERE id = ?",
        ['2026-11-24T09:00:00.000Z', voided.id],
      ),
    );
    expect(await t.vaccines.listOpenDueItems(t.pet.id)).toEqual([
      {
        id: t.dueId,
        vaccinationId: t.first.id,
        vaccineName: 'Rabies',
        administeredOn: '2025-11-01',
        dueOn: '2026-11-01',
        overdue: true,
      },
      {
        id: today.nextDue!.id,
        vaccinationId: today.id,
        vaccineName: 'Today',
        administeredOn: '2026-11-10',
        dueOn: '2026-11-24',
        overdue: false,
      },
      {
        id: far.nextDue!.id,
        vaccinationId: far.id,
        vaccineName: 'Far',
        administeredOn: '2026-11-10',
        dueOn: '2027-06-01',
        overdue: false,
      },
    ]);
  });

  it('works for an archived pet and answers NOT_FOUND for unknown or foreign pets', async () => {
    const t = await setup();
    await t.db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T09:00:00.000Z', t.pet.id]),
    );
    expect(await t.vaccines.listOpenDueItems(t.pet.id)).toHaveLength(1);
    const other = await addOtherOwnerPet(t.db);
    for (const id of [other.petId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await rejection(t.vaccines.listOpenDueItems(id))).code).toBe('NOT_FOUND');
    }
  });
});

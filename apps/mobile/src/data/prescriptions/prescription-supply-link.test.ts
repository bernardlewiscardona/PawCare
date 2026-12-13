import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import {
  NOW,
  addOtherOwnerItem,
  archivePet,
  fieldsOf,
  rejection,
  setupInventory,
  voidRecord,
} from '../inventory/inventory-test-setup';
import { INVALID } from '../shape';
import { createPrescriptionRepository } from './prescription-repository';
import type { CreatePrescriptionInput, UpdatePrescriptionInput } from '../types';

// IN-03-RX: a prescription links to the household supply it is given from. The link implies no
// dose, unit or stock effect, and the supply's own pet links don't matter.

const archiveItem = (db: Database, id: string) =>
  db.write(['inventory_items'], (c) =>
    c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [NOW.toISOString(), id]),
  );

const logs = (db: Database) =>
  db.read((c) =>
    c.all<{ action: string; entity_id: string; entity_version: number; fields: string }>(
      `SELECT action, entity_id, entity_version, fields FROM change_log
       WHERE entity_type = 'care_record' ORDER BY rowid`,
    ),
  );

const prescriptionCount = (db: Database) =>
  db.read(async (c) => (await c.get<{ n: number }>('SELECT count(*) AS n FROM prescriptions'))!.n);

async function setup() {
  const data = await setupInventory();
  const item = await data.inventory.create({
    name: 'Pills',
    category: 'MEDICATION',
    unit: 'TABLET',
  });
  const base: CreatePrescriptionInput = {
    petId: data.rex.id,
    medicationName: 'Apoquel 16 mg',
    doseInstructions: '1 tablet with food',
    startsOn: '2026-12-01',
    scheduleMode: 'AS_NEEDED',
  };
  return { ...data, item, base };
}

describe('prescriptions.create: supply link (IN-03-RX)', () => {
  it('links a supply and returns it', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id });
    expect(rx.inventoryItemId).toBe(t.item.id);
    expect((await t.prescriptions.get(rx.id)).inventoryItemId).toBe(t.item.id);
    expect((await t.prescriptions.listForPet(t.rex.id)).data[0]!.inventoryItemId).toBe(t.item.id);
    const [created] = await logs(t.db);
    expect(created).toMatchObject({ action: 'prescription.created', entity_id: rx.id });
    expect(JSON.parse(created!.fields)).toEqual([
      'petId',
      'medicationName',
      'doseInstructions',
      'startsOn',
      'scheduleMode',
      'inventoryItemId',
    ]);
    // Linking adds no pet link to the supply.
    expect((await t.inventory.get(t.item.id)).pets).toEqual([]);
  });

  it('without a supply the link is null', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create(t.base);
    expect(rx.inventoryItemId).toBeNull();
    const [created] = await logs(t.db);
    expect(JSON.parse(created!.fields)).not.toContain('inventoryItemId');
  });

  it('links any category to any pet', async () => {
    const t = await setup();
    const food = await t.inventory.create({
      name: 'Renal diet',
      category: 'FOOD',
      unit: 'GRAM',
      petIds: [t.mochi.id],
    });
    const rx = await t.prescriptions.create({ ...t.base, inventoryItemId: food.id });
    expect(rx.inventoryItemId).toBe(food.id);
  });

  it('an unknown, malformed, other owner’s or archived item is NOT_FOUND and writes nothing', async () => {
    const t = await setup();
    const other = await addOtherOwnerItem(t.db);
    const archived = await t.inventory.create({
      name: 'Old pills',
      category: 'MEDICATION',
      unit: 'TABLET',
    });
    await archiveItem(t.db, archived.id);
    for (const id of [crypto.randomUUID(), 'nope', other.itemId, archived.id]) {
      const e = await rejection(t.prescriptions.create({ ...t.base, inventoryItemId: id }));
      expect(e.code).toBe('NOT_FOUND');
    }
    expect(await prescriptionCount(t.db)).toBe(0);
  });

  it('a non-string item is INVALID', async () => {
    const t = await setup();
    const e = await rejection(
      t.prescriptions.create({
        ...t.base,
        inventoryItemId: 7,
      } as unknown as CreatePrescriptionInput),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e).inventoryItemId).toEqual([INVALID]);
  });

  // The pet and the item are both checked before the field rules. Which of the two answers first
  // can't be seen, since both answer the same generic NOT_FOUND.
  it('an archived pet is NOT_FOUND with a valid item, and a bad item comes before field errors', async () => {
    const t = await setup();
    await archivePet(t.db, t.rex.id);
    const e = await rejection(t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id }));
    expect(e.code).toBe('NOT_FOUND');
    expect(await prescriptionCount(t.db)).toBe(0);
    const u = await rejection(
      t.prescriptions.create({
        ...t.base,
        petId: t.mochi.id,
        medicationName: ' ',
        inventoryItemId: crypto.randomUUID(),
      }),
    );
    expect(u.code).toBe('NOT_FOUND');
  });
});

describe('prescriptions.update: supply link (IN-03-RX)', () => {
  const scheduleVersion = (db: Database, id: string) =>
    db.read(
      async (c) =>
        (await c.get<{ v: number }>(
          'SELECT schedule_version AS v FROM prescriptions WHERE record_id = ?',
          [id],
        ))!.v,
    );

  async function daily() {
    const t = await setup();
    const rx = await t.prescriptions.create({
      ...t.base,
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00'],
    });
    return { ...t, rx };
  }

  it('links without touching the schedule', async () => {
    const t = await daily();
    const updated = await t.prescriptions.update({
      id: t.rx.id,
      version: 1,
      inventoryItemId: t.item.id,
    });
    expect(updated).toMatchObject({ inventoryItemId: t.item.id, version: 2 });
    expect(await scheduleVersion(t.db, t.rx.id)).toBe(1);
    expect((await logs(t.db)).at(-1)).toEqual({
      action: 'prescription.updated',
      entity_id: t.rx.id,
      entity_version: 2,
      fields: '["inventoryItemId"]',
    });
  });

  it('changes to another item and clears with null', async () => {
    const t = await daily();
    const other = await t.inventory.create({ name: 'Spare', category: 'SUPPLY', unit: 'PIECE' });
    await t.prescriptions.update({ id: t.rx.id, version: 1, inventoryItemId: t.item.id });
    const moved = await t.prescriptions.update({
      id: t.rx.id,
      version: 2,
      inventoryItemId: other.id,
    });
    expect(moved).toMatchObject({ inventoryItemId: other.id, version: 3 });
    const cleared = await t.prescriptions.update({
      id: t.rx.id,
      version: 3,
      inventoryItemId: null,
    });
    expect(cleared).toMatchObject({ inventoryItemId: null, version: 4 });
    expect(await scheduleVersion(t.db, t.rx.id)).toBe(1);
  });

  it('resending the same item changes nothing', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id });
    const before = (await logs(t.db)).length;
    const same = await t.prescriptions.update({
      id: rx.id,
      version: 1,
      inventoryItemId: t.item.id,
    });
    expect(same).toMatchObject({ inventoryItemId: t.item.id, version: 1 });
    expect(await logs(t.db)).toHaveLength(before);
  });

  it('keeps a link to an item archived since', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id });
    await archiveItem(t.db, t.item.id);
    const renamed = await t.prescriptions.update({
      id: rx.id,
      version: 1,
      medicationName: 'Apoquel 5.4 mg',
    });
    expect(renamed).toMatchObject({ inventoryItemId: t.item.id, version: 2 });
    const resent = await t.prescriptions.update({
      id: rx.id,
      version: 2,
      inventoryItemId: t.item.id,
    });
    expect(resent).toMatchObject({ inventoryItemId: t.item.id, version: 2 });
  });

  it('an archived, other owner’s or unknown new item is NOT_FOUND', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create(t.base);
    const other = await addOtherOwnerItem(t.db);
    const archived = await t.inventory.create({ name: 'Old', category: 'SUPPLY', unit: 'PIECE' });
    await archiveItem(t.db, archived.id);
    for (const id of [archived.id, other.itemId, crypto.randomUUID(), 'nope']) {
      const e = await rejection(
        t.prescriptions.update({ id: rx.id, version: 1, inventoryItemId: id }),
      );
      expect(e.code).toBe('NOT_FOUND');
    }
    expect(await t.prescriptions.get(rx.id)).toEqual(rx);
  });

  it('another owner’s prescription is NOT_FOUND with one of your own items, and stays as it was', async () => {
    const t = await setup();
    const other = await addOtherOwnerItem(t.db);
    const theirs = createPrescriptionRepository(t.db, t.deps, other.ownerId);
    const rx = await theirs.create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: '1 tablet',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
      inventoryItemId: other.itemId,
    });
    const e = await rejection(
      t.prescriptions.update({ id: rx.id, version: 1, inventoryItemId: t.item.id }),
    );
    expect(e.code).toBe('NOT_FOUND');
    expect(e.details).toBeNull();
    expect(await theirs.get(rx.id)).toEqual(rx);
  });

  it('an unusable item is NOT_FOUND before a stale version', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create(t.base);
    const other = await addOtherOwnerItem(t.db);
    const e = await rejection(
      t.prescriptions.update({ id: rx.id, version: 9, inventoryItemId: other.itemId }),
    );
    expect(e.code).toBe('NOT_FOUND');
  });

  it('a voided prescription can’t be relinked', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id });
    await voidRecord(t.db, rx.id);
    const e = await rejection(
      t.prescriptions.update({ id: rx.id, version: 1, inventoryItemId: null }),
    );
    expect(e.code).toBe('CONFLICT');
  });

  it('stop and void keep the link', async () => {
    const t = await setup();
    const stopped = await t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id });
    await t.prescriptions.stop({ id: stopped.id, version: 1 });
    expect((await t.prescriptions.get(stopped.id)).inventoryItemId).toBe(t.item.id);
    const voided = await t.prescriptions.create({ ...t.base, inventoryItemId: t.item.id });
    await t.prescriptions.void({ id: voided.id, version: 1, reason: 'Entered twice' });
    expect((await t.prescriptions.get(voided.id)).inventoryItemId).toBe(t.item.id);
  });

  it('a non-string, non-null item is INVALID', async () => {
    const t = await setup();
    const rx = await t.prescriptions.create(t.base);
    const e = await rejection(
      t.prescriptions.update({
        id: rx.id,
        version: 1,
        inventoryItemId: 7,
      } as unknown as UpdatePrescriptionInput),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e).inventoryItemId).toEqual([INVALID]);
  });
});

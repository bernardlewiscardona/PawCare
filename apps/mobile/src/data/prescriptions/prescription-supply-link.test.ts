import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import {
  NOW,
  addOtherOwnerItem,
  archivePet,
  fieldsOf,
  rejection,
  setupInventory,
} from '../inventory/inventory-test-setup';
import { INVALID } from '../shape';
import type { CreatePrescriptionInput } from '../types';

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

  it('an unknown pet is NOT_FOUND before the item, and the item before field errors', async () => {
    const t = await setup();
    await archivePet(t.db, t.rex.id);
    const e = await rejection(
      t.prescriptions.create({ ...t.base, inventoryItemId: crypto.randomUUID() }),
    );
    expect(e.code).toBe('NOT_FOUND');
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

import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { createInventoryRepository } from './inventory-repository';
import {
  NOW,
  addOtherOwnerItem,
  archivePet,
  fieldsOf,
  rejection,
  setupInventory,
} from './inventory-test-setup';

const tableCounts = (db: Awaited<ReturnType<typeof setupInventory>>['db']) =>
  db.read(async (c) => {
    const out: Record<string, number> = {};
    for (const t of [
      'inventory_items',
      'inventory_pets',
      'stock_batches',
      'stock_transactions',
      'stock_entries',
    ]) {
      out[t] = (await c.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`))!.n;
    }
    return out;
  });

describe('inventory: create', () => {
  it('writes the item and its opening balance together', async () => {
    const { inventory, db, rex, mochi, ownerId } = await setupInventory();
    const item = await inventory.create({
      name: ' Small-breed kibble ',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: '1250.5',
      petIds: [rex.id, mochi.id],
    });
    expect(item).toEqual({
      id: expect.any(String),
      name: 'Small-breed kibble',
      category: 'FOOD',
      unit: 'GRAM',
      pets: [
        { id: mochi.id, name: 'Mochi', archived: false },
        { id: rex.id, name: 'Rex', archived: false },
      ],
      physicalQuantity: 1250.5,
      usableQuantity: 1250.5,
      lowStockThreshold: null,
      expiryLeadDays: 7,
      lowStock: false,
      expiresSoon: false,
      archivedAt: null,
      version: 1,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    expect(await inventory.get(item.id)).toEqual({
      ...item,
      batches: [
        {
          id: expect.any(String),
          batchLabel: null,
          expiresOn: null,
          remainingQuantity: 1250.5,
          status: 'UNKNOWN_EXPIRY',
          expiresSoon: false,
        },
      ],
      prescriptions: [],
    });

    const ledger = await db.read(async (c) => ({
      batches: await c.all(
        'SELECT owner_id, batch_label, expires_on, remaining_milli FROM stock_batches',
      ),
      transactions: await c.all<{ id: string; request_key: string }>(
        'SELECT id, owner_id, type, reason, pet_id, prescription_id, request_key, recorded_at FROM stock_transactions',
      ),
      entries: await c.all(
        'SELECT owner_id, transaction_type, signed_quantity_milli FROM stock_entries',
      ),
    }));
    expect(ledger.batches).toEqual([
      { owner_id: ownerId, batch_label: null, expires_on: null, remaining_milli: 1_250_500 },
    ]);
    expect(ledger.transactions).toEqual([
      {
        id: expect.any(String),
        owner_id: ownerId,
        type: 'OPENING',
        reason: null,
        pet_id: null,
        prescription_id: null,
        request_key: ledger.transactions[0]!.id,
        recorded_at: NOW.toISOString(),
      },
    ]);
    expect(ledger.entries).toEqual([
      { owner_id: ownerId, transaction_type: 'OPENING', signed_quantity_milli: 1_250_500 },
    ]);
  });

  it('logs the item and its opening transaction by field names only', async () => {
    const { inventory, db } = await setupInventory();
    const item = await inventory.create({
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 500,
    });
    const log = await db.read((c) =>
      c.all<{ entity_type: string; entity_id: string; action: string; fields: string }>(
        `SELECT entity_type, entity_id, entity_version, action, fields FROM change_log
         WHERE entity_type IN ('inventory_item', 'stock_transaction') ORDER BY rowid`,
      ),
    );
    expect(log).toEqual([
      {
        entity_type: 'inventory_item',
        entity_id: item.id,
        entity_version: 1,
        action: 'inventory_item.created',
        fields: '["name","category","unit","petIds","lowStockThreshold","expiryLeadDays"]',
      },
      {
        entity_type: 'stock_transaction',
        entity_id: expect.any(String),
        entity_version: 1,
        action: 'stock_transaction.opening',
        fields: '["quantity"]',
      },
    ]);
    expect(JSON.stringify(log)).not.toContain('Kibble');
  });

  it('starts at zero when no quantity is given, still with an opening batch', async () => {
    const { inventory, db } = await setupInventory();
    const item = await inventory.create({ name: 'Litter', category: 'SUPPLY', unit: 'PIECE' });
    expect(item).toMatchObject({ pets: [], physicalQuantity: 0 });
    const zero = await inventory.create({
      name: 'Litter',
      category: 'SUPPLY',
      unit: 'PIECE',
      initialQuantity: '0',
    });
    expect(zero.physicalQuantity).toBe(0);
    expect(await tableCounts(db)).toMatchObject({
      stock_batches: 2,
      stock_transactions: 2,
      stock_entries: 2,
    });
  });

  it('allows duplicate names as separate items', async () => {
    const { inventory } = await setupInventory();
    const a = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const b = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    expect(a.id).not.toBe(b.id);
  });

  it('shares one item across several pets, counting a repeated pet once', async () => {
    const { inventory, rex, mochi } = await setupInventory();
    const item = await inventory.create({
      name: 'Shampoo',
      category: 'SUPPLY',
      unit: 'MILLILITER',
      petIds: [rex.id, rex.id, mochi.id],
    });
    expect(item.pets.map((p) => p.id)).toEqual([mochi.id, rex.id]);
  });

  it('takes three decimals and whole discrete quantities, never rounding', async () => {
    const { inventory } = await setupInventory();
    const syrup = await inventory.create({
      name: 'Syrup',
      category: 'MEDICATION',
      unit: 'MILLILITER',
      initialQuantity: '1.230',
    });
    expect(syrup.physicalQuantity).toBe(1.23);
    const tabs = await inventory.create({
      name: 'Tabs',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: '30.0',
    });
    expect(tabs.physicalQuantity).toBe(30);

    const e = await rejection(
      inventory.create({ name: 'X', category: 'FOOD', unit: 'GRAM', initialQuantity: '1.2345' }),
    );
    expect(fieldsOf(e)).toEqual({ initialQuantity: ['Enter up to 3 decimal places.'] });
    const whole = await rejection(
      inventory.create({ name: 'X', category: 'MEDICATION', unit: 'TABLET', initialQuantity: 2.5 }),
    );
    expect(fieldsOf(whole)).toEqual({
      initialQuantity: ['This unit counts whole items. Enter a whole number.'],
    });
  });

  it('rejects a quantity below zero and writes nothing', async () => {
    const { inventory, db } = await setupInventory();
    const e = await rejection(
      inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM', initialQuantity: -1 }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({ initialQuantity: ['Enter a quantity of 0 or more.'] });
    expect(await tableCounts(db)).toEqual({
      inventory_items: 0,
      inventory_pets: 0,
      stock_batches: 0,
      stock_transactions: 0,
      stock_entries: 0,
    });
  });

  it('lists every field error together', async () => {
    const { inventory } = await setupInventory();
    const e = await rejection(
      inventory.create({
        name: '  ',
        category: 'GROOMING' as never,
        unit: 'KILOGRAM' as never,
        initialQuantity: 'lots',
      }),
    );
    expect(fieldsOf(e)).toEqual({
      name: ['Enter a name of 1–150 characters.'],
      category: ['Choose a category.'],
      unit: ['Choose a unit.'],
      initialQuantity: ['Enter a quantity as a number.'],
    });
  });

  it('checks the shape first', async () => {
    const { inventory } = await setupInventory();
    const e = await rejection(
      inventory.create({ name: 5, petIds: 'x', extra: 1, initialQuantity: true } as never),
    );
    expect(fieldsOf(e)).toEqual({
      name: [INVALID],
      category: [REQUIRED],
      unit: [REQUIRED],
      petIds: [INVALID],
      initialQuantity: [INVALID],
      extra: [NOT_ALLOWED],
    });
    const ids = await rejection(
      inventory.create({ name: 'A', category: 'FOOD', unit: 'GRAM', petIds: [1] } as never),
    );
    expect(fieldsOf(ids)).toEqual({ petIds: [INVALID] });
  });

  it("rejects another owner's pet, an unknown pet or an archived pet as not found", async () => {
    const { inventory, db, rex, mochi } = await setupInventory();
    const other = await addOtherOwnerItem(db);
    await archivePet(db, mochi.id);
    for (const petIds of [
      [rex.id, other.petId],
      ['01900000-0000-7000-8000-0000000000ff'],
      ['not-a-uuid'],
      [mochi.id],
    ]) {
      const e = await rejection(
        inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM', petIds }),
      );
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
      expect(e.details).toBeNull();
    }
    expect((await tableCounts(db)).inventory_items).toBe(1); // only the other owner's
  });

  it('rolls everything back when a step fails partway', async () => {
    const { db, deps, ownerId, rex } = await setupInventory();
    let calls = 0;
    const failing = createInventoryRepository(
      db,
      {
        ...deps,
        newId: () => {
          calls += 1;
          if (calls > 3) throw new Error('boom');
          return deps.newId();
        },
      },
      ownerId,
    );
    await expect(
      failing.create({
        name: 'Kibble',
        category: 'FOOD',
        unit: 'GRAM',
        initialQuantity: 5,
        petIds: [rex.id],
      }),
    ).rejects.toThrow('boom');
    expect(await tableCounts(db)).toEqual({
      inventory_items: 0,
      inventory_pets: 0,
      stock_batches: 0,
      stock_transactions: 0,
      stock_entries: 0,
    });
  });
});

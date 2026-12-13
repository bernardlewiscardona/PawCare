import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { CURSOR_MESSAGE, PAGE_SIZE_MESSAGE } from '../paging';
import { REQUIRED } from '../shape';
import { createInventoryRepository } from './inventory-repository';
import {
  NOW,
  addOtherOwnerItem,
  fieldsOf,
  rejection,
  setupInventory,
} from './inventory-test-setup';

const minutesLater = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe('inventory: activity', () => {
  it("lists an item's entries newest first with their batches", async () => {
    const data = await setupInventory();
    const { db, deps, ownerId, rex } = data;
    const at = (n: number) =>
      createInventoryRepository(db, { ...deps, now: () => minutesLater(n) }, ownerId);
    const item = await data.inventory.create({
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 5,
      petIds: [rex.id],
    });
    const opening = (await data.inventory.get(item.id)).batches[0]!.id;
    const restocked = await at(1).restock({ itemId: item.id, quantity: 10, batchLabel: 'Lot 7' });
    const lot7 = restocked.batches.find((b) => b.batchLabel === 'Lot 7')!.id;
    await at(2).use({ itemId: item.id, quantity: 12, petId: rex.id });
    await at(3).dispose({ itemId: item.id, batchId: lot7, quantity: 1, reason: 'Torn bag' });

    const page = await data.inventory.activity({ itemId: item.id });
    expect(page.nextCursor).toBeNull();
    expect(page.data.map((e) => e.type)).toEqual(['DISPOSE', 'USE', 'RESTOCK', 'OPENING']);
    const [dispose, use, restock, open] = page.data;
    expect(use).toEqual({
      id: expect.any(String),
      type: 'USE',
      quantity: -12,
      recordedAt: minutesLater(2).toISOString(),
      reason: null,
      petId: rex.id,
      prescriptionId: null,
      reversesTransactionId: null,
      reversedByTransactionId: null,
      batches: [
        { batchId: opening, batchLabel: null, quantity: -5 },
        { batchId: lot7, batchLabel: 'Lot 7', quantity: -7 },
      ],
    });
    expect(dispose).toMatchObject({
      quantity: -1,
      reason: 'Torn bag',
      batches: [{ batchId: lot7, batchLabel: 'Lot 7', quantity: -1 }],
    });
    expect(restock).toMatchObject({ quantity: 10, recordedAt: minutesLater(1).toISOString() });
    expect(open).toMatchObject({ quantity: 5, recordedAt: NOW.toISOString() });
  });

  it('pages 20 by default and up to 100, with an ID tiebreak', async () => {
    const { inventory, db, item } = await (async () => {
      const data = await setupInventory();
      const created = await data.inventory.create({
        name: 'Litter',
        category: 'SUPPLY',
        unit: 'GRAM',
        initialQuantity: 100,
      });
      return { ...data, item: created };
    })();
    const batchId = (await inventory.get(item.id)).batches[0]!.id;
    for (let i = 0; i < 24; i++) {
      await inventory.adjust({ itemId: item.id, batchId, change: -1, reason: 'Daily scoop' });
    }
    const ids = (
      await db.read((c) =>
        c.all<{ id: string }>('SELECT id FROM stock_transactions WHERE item_id = ?', [item.id]),
      )
    )
      .map((r) => r.id)
      .sort()
      .reverse();
    expect(ids).toHaveLength(25);

    const first = await inventory.activity({ itemId: item.id });
    expect(first.data.map((e) => e.id)).toEqual(ids.slice(0, 20));
    expect(first.nextCursor).toBe(ids[19]);
    const second = await inventory.activity({ itemId: item.id, cursor: first.nextCursor! });
    expect(second.data.map((e) => e.id)).toEqual(ids.slice(20));
    expect(second.nextCursor).toBeNull();
    expect((await inventory.activity({ itemId: item.id, limit: 100 })).data).toHaveLength(25);

    const tooMany = await rejection(inventory.activity({ itemId: item.id, limit: 101 }));
    expect(fieldsOf(tooMany)).toEqual({ limit: [PAGE_SIZE_MESSAGE] });
    const other = await inventory.create({ name: 'Other', category: 'FOOD', unit: 'GRAM' });
    const otherTx = (await inventory.activity({ itemId: other.id })).data[0]!.id;
    const wrongCursor = await rejection(inventory.activity({ itemId: item.id, cursor: otherTx }));
    expect(fieldsOf(wrongCursor)).toEqual({ cursor: [CURSOR_MESSAGE] });
  });

  it("reads an archived item's history", async () => {
    const { inventory, db } = await setupInventory();
    const item = await inventory.create({
      name: 'Old',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 2,
    });
    await db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [
        NOW.toISOString(),
        item.id,
      ]),
    );
    const page = await inventory.activity({ itemId: item.id });
    expect(page.data.map((e) => e.type)).toEqual(['OPENING']);
  });

  it("answers not found for another owner's, unknown or malformed item", async () => {
    const { inventory, db } = await setupInventory();
    const other = await addOtherOwnerItem(db);
    for (const itemId of [other.itemId, '01900000-0000-7000-8000-00000000ffff', 'not-an-id']) {
      const error = await rejection(inventory.activity({ itemId }));
      expect(error.code, itemId).toBe(ErrorCode.NOT_FOUND);
    }
    const shape = await rejection(inventory.activity({} as never));
    expect(fieldsOf(shape)).toEqual({ itemId: [REQUIRED] });
  });
});

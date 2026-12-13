import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import type { StockTransactionType } from '../types';
import { createInventoryRepository } from './inventory-repository';
import {
  ALREADY_REVERSED_MESSAGE,
  BATCH_LIMIT_MESSAGE,
  NOT_REVERSIBLE_MESSAGE,
  REVERSAL_BLOCKED_MESSAGE,
} from './stock-movements';
import {
  NOW,
  addBatch,
  addOtherOwnerItem,
  fieldsOf,
  ledgerCounts,
  rejection,
  setupInventory,
} from './inventory-test-setup';

// NOW is 2026-12-11T02:00:00Z and the owner lives in Asia/Manila: today is 2026-12-11.

/** Kibble (GRAM) with batch A (2027-01-31, 3 g) and B (2027-03-01, 4 g). */
async function setupStock() {
  const data = await setupInventory();
  const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
  const add = (quantityMilli: number, expiresOn: string, batchLabel: string) =>
    // A day earlier, so the test's own entries are the newest in `activity`.
    addBatch(data.db, data.ownerId, item.id, {
      quantityMilli,
      expiresOn,
      batchLabel,
      createdAt: '2026-12-10T02:00:00.000Z',
    });
  const A = await add(3000, '2027-01-31', 'A');
  const B = await add(4000, '2027-03-01', 'B');
  /** The newest transaction of this type on `itemId`. */
  const latest = async (type: StockTransactionType, itemId = item.id) =>
    (await data.inventory.activity({ itemId })).data.find((e) => e.type === type)!;
  return { ...data, item, A, B, latest };
}

const balances = (detail: {
  batches: { batchLabel: string | null; remainingQuantity: number }[];
}) => Object.fromEntries(detail.batches.map((b) => [b.batchLabel, b.remainingQuantity]));

describe('inventory: reverse', () => {
  it('reverses a use back into the same batches', async () => {
    const { inventory, db, item, A, B, latest } = await setupStock();
    await inventory.use({ itemId: item.id, quantity: 5 });
    const use = await latest('USE');
    const result = await inventory.reverse({ itemId: item.id, transactionId: use.id });
    expect(balances(result)).toEqual({ A: 3, B: 4 });

    const page = await inventory.activity({ itemId: item.id });
    const reversal = page.data.find((e) => e.type === 'REVERSE')!;
    expect(page.data.find((e) => e.id === use.id)!.reversedByTransactionId).toBe(reversal.id);
    expect(reversal).toMatchObject({
      quantity: 5,
      reversesTransactionId: use.id,
      reversedByTransactionId: null,
      batches: [
        { batchId: A, quantity: 3 },
        { batchId: B, quantity: 2 },
      ],
    });
    const log = await db.read((c) =>
      c.all(
        `SELECT entity_type, entity_id, action, fields FROM change_log
         WHERE action = 'stock_transaction.reverse'`,
      ),
    );
    expect(log).toEqual([
      {
        entity_type: 'stock_transaction',
        entity_id: reversal.id,
        action: 'stock_transaction.reverse',
        fields: '["transactionId"]',
      },
    ]);
  });

  it('reverses a use even after its batch was emptied or expired', async () => {
    const { inventory, db, deps, ownerId, item, A, latest } = await setupStock();
    await inventory.use({ itemId: item.id, quantity: 2, batchId: A });
    const use = await latest('USE');
    await inventory.dispose({ itemId: item.id, batchId: A, quantity: 1, reason: 'Spilled' });
    expect(balances(await inventory.get(item.id)).A).toBeUndefined();
    expect(balances(await inventory.reverse({ itemId: item.id, transactionId: use.id })).A).toBe(2);

    const today = await addBatch(db, ownerId, item.id, {
      quantityMilli: 1000,
      expiresOn: '2026-12-11',
      batchLabel: 'T',
    });
    await inventory.use({ itemId: item.id, quantity: 1, batchId: today });
    const lastUse = await latest('USE');
    // 12 Dec in Manila: batch T has expired; the reversal still puts the stock back, as expired.
    const later = createInventoryRepository(
      db,
      { ...deps, now: () => new Date('2026-12-11T17:00:00Z') },
      ownerId,
    );
    const result = await later.reverse({ itemId: item.id, transactionId: lastUse.id });
    expect(result.batches.find((b) => b.batchLabel === 'T')).toMatchObject({
      remainingQuantity: 1,
      status: 'EXPIRED',
    });
  });

  it('reverses a restock, a disposal and an adjustment', async () => {
    const { inventory, item, A, B, latest } = await setupStock();
    await inventory.restock({ itemId: item.id, quantity: 6, batchLabel: 'R' });
    await inventory.reverse({ itemId: item.id, transactionId: (await latest('RESTOCK')).id });
    await inventory.dispose({ itemId: item.id, batchId: A, quantity: 1, reason: 'Torn' });
    await inventory.reverse({ itemId: item.id, transactionId: (await latest('DISPOSE')).id });
    await inventory.adjust({ itemId: item.id, batchId: B, change: '-1.5', reason: 'Recount' });
    const result = await inventory.reverse({
      itemId: item.id,
      transactionId: (await latest('ADJUST')).id,
    });
    expect(balances(result)).toEqual({ A: 3, B: 4 });
  });

  it('blocks reversing a restock that was partly used', async () => {
    const { inventory, db, item, latest } = await setupStock();
    const restocked = await inventory.restock({
      itemId: item.id,
      quantity: 6,
      batchLabel: 'R',
      expiresOn: '2026-12-20',
    });
    const R = restocked.batches.find((b) => b.batchLabel === 'R')!.id;
    await inventory.use({ itemId: item.id, quantity: 1, batchId: R });
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.reverse({ itemId: item.id, transactionId: (await latest('RESTOCK')).id }),
    );
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(REVERSAL_BLOCKED_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('blocks a reversal that would take a batch over the most it can hold', async () => {
    const { inventory, db, ownerId, item, latest } = await setupStock();
    const full = await addBatch(db, ownerId, item.id, { quantityMilli: 999_999_999_999 });
    await inventory.dispose({ itemId: item.id, batchId: full, quantity: 1, reason: 'Spilled' });
    const disposal = await latest('DISPOSE');
    await inventory.adjust({ itemId: item.id, batchId: full, change: 1, reason: 'Recount' });
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.reverse({ itemId: item.id, transactionId: disposal.id }),
    );
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(BATCH_LIMIT_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('reverses an entry only once', async () => {
    const { inventory, db, item, latest } = await setupStock();
    await inventory.use({ itemId: item.id, quantity: 1 });
    const use = await latest('USE');
    await inventory.reverse({ itemId: item.id, transactionId: use.id });
    const before = await ledgerCounts(db);
    const error = await rejection(inventory.reverse({ itemId: item.id, transactionId: use.id }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(ALREADY_REVERSED_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it("won't reverse the opening entry or a reversal", async () => {
    const { inventory, db, item, latest } = await setupStock();
    await inventory.use({ itemId: item.id, quantity: 1 });
    await inventory.reverse({ itemId: item.id, transactionId: (await latest('USE')).id });
    const before = await ledgerCounts(db);
    for (const type of ['OPENING', 'REVERSE'] as const) {
      const error = await rejection(
        inventory.reverse({ itemId: item.id, transactionId: (await latest(type)).id }),
      );
      expect(error.code, type).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(error)).toEqual({ transactionId: [NOT_REVERSIBLE_MESSAGE] });
    }
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it("answers not found for what it can't reach", async () => {
    const { inventory, db, item, latest } = await setupStock();
    const other = await addOtherOwnerItem(db);
    const treats = await inventory.create({
      name: 'Treats',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 2,
    });
    await inventory.use({ itemId: treats.id, quantity: 1 });
    const treatsUse = await latest('USE', treats.id);
    await inventory.use({ itemId: item.id, quantity: 1 });
    const use = await latest('USE');
    const theirTx = '01900000-0000-7000-8000-0000000000c3';
    const archived = await inventory.create({
      name: 'Old',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 5,
    });
    await inventory.use({ itemId: archived.id, quantity: 1 });
    const archivedUse = await latest('USE', archived.id);
    await db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [
        NOW.toISOString(),
        archived.id,
      ]),
    );
    const before = await ledgerCounts(db);
    for (const [itemId, transactionId] of [
      [item.id, treatsUse.id],
      [item.id, theirTx],
      [other.itemId, theirTx],
      [item.id, '01900000-0000-7000-8000-00000000ffff'],
      [item.id, 'not-an-id'],
      ['not-an-id', use.id],
      [archived.id, archivedUse.id],
    ]) {
      const error = await rejection(
        inventory.reverse({ itemId: itemId!, transactionId: transactionId! }),
      );
      expect(error.code, `${itemId} ${transactionId}`).toBe(ErrorCode.NOT_FOUND);
    }
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('checks the shape first', async () => {
    const { inventory, item } = await setupStock();
    expect(fieldsOf(await rejection(inventory.reverse({} as never)))).toEqual({
      itemId: [REQUIRED],
      transactionId: [REQUIRED],
    });
    expect(
      fieldsOf(
        await rejection(
          inventory.reverse({ itemId: item.id, transactionId: 3, reason: 'x' } as never),
        ),
      ),
    ).toEqual({ transactionId: [INVALID], reason: [NOT_ALLOWED] });
  });
});

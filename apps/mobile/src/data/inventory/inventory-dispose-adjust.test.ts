import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { BATCH_LIMIT_MESSAGE, NOT_ENOUGH_STOCK_MESSAGE } from './stock-movements';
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

const REASON_ERROR = 'Enter a reason of 1–500 characters.';

/** Kibble (GRAM) with batch A (usable, 3 g) and X (expired, 5 g). */
async function setupStock() {
  const data = await setupInventory();
  const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
  const A = await addBatch(data.db, data.ownerId, item.id, {
    quantityMilli: 3000,
    expiresOn: '2027-01-31',
    batchLabel: 'A',
  });
  const X = await addBatch(data.db, data.ownerId, item.id, {
    quantityMilli: 5000,
    expiresOn: '2026-12-10',
    batchLabel: 'X',
  });
  return { ...data, item, A, X };
}

const balances = (detail: {
  batches: { batchLabel: string | null; remainingQuantity: number }[];
}) => Object.fromEntries(detail.batches.map((b) => [b.batchLabel, b.remainingQuantity]));

const lastOf = (db: Awaited<ReturnType<typeof setupStock>>['db'], type: string) =>
  db.read(async (c) => ({
    tx: await c.get<{ id: string; reason: string | null }>(
      `SELECT id, type, reason, pet_id, prescription_id FROM stock_transactions WHERE type = ?
       ORDER BY rowid DESC LIMIT 1`,
      [type],
    ),
    entries: await c.all(
      `SELECT batch_id, signed_quantity_milli FROM stock_entries WHERE transaction_type = ?
       ORDER BY rowid`,
      [type],
    ),
    log: await c.all(
      `SELECT entity_type, action, fields FROM change_log WHERE action = ? ORDER BY rowid`,
      [`stock_transaction.${type.toLowerCase()}`],
    ),
  }));

describe('inventory: dispose', () => {
  it('disposes of part of an expired batch with a reason', async () => {
    const { inventory, db, item, X } = await setupStock();
    const result = await inventory.dispose({
      itemId: item.id,
      batchId: X,
      quantity: '2',
      reason: ' Mouldy ',
    });
    expect(balances(result)).toEqual({ A: 3, X: 3 });
    expect(result).toMatchObject({ physicalQuantity: 6, usableQuantity: 3 });
    const ledger = await lastOf(db, 'DISPOSE');
    expect(ledger.tx).toEqual({
      id: ledger.tx!.id,
      type: 'DISPOSE',
      reason: 'Mouldy',
      pet_id: null,
      prescription_id: null,
    });
    expect(ledger.entries).toEqual([{ batch_id: X, signed_quantity_milli: -2000 }]);
    expect(ledger.log).toEqual([
      {
        entity_type: 'stock_transaction',
        action: 'stock_transaction.dispose',
        fields: '["batchId","quantity","reason"]',
      },
    ]);
  });

  it('disposes of a whole batch, which then drops out of the list', async () => {
    const { inventory, item, A } = await setupStock();
    const result = await inventory.dispose({
      itemId: item.id,
      batchId: A,
      quantity: 3,
      reason: 'Spilled',
    });
    expect(balances(result)).toEqual({ X: 5 });
    expect(result.usableQuantity).toBe(0);
  });

  it('refuses to dispose of more than the batch holds', async () => {
    const { inventory, db, item, A } = await setupStock();
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.dispose({ itemId: item.id, batchId: A, quantity: '3.001', reason: 'Spilled' }),
    );
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(NOT_ENOUGH_STOCK_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('reports every field error together', async () => {
    const { inventory, db, item, A } = await setupStock();
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.dispose({ itemId: item.id, batchId: A, quantity: '0', reason: ' ' }),
    );
    expect(fieldsOf(error)).toEqual({
      quantity: ['Enter a quantity greater than 0.'],
      reason: [REASON_ERROR],
    });
    expect(await ledgerCounts(db)).toEqual(before);
  });
});

describe('inventory: adjust', () => {
  it('adjusts a batch down and up', async () => {
    const { inventory, db, item, X } = await setupStock();
    await inventory.adjust({ itemId: item.id, batchId: X, change: '-2', reason: 'Recount' });
    const result = await inventory.adjust({
      itemId: item.id,
      batchId: X,
      change: '+1.5',
      reason: 'Found a bag',
    });
    expect(balances(result)).toEqual({ A: 3, X: 4.5 });
    const ledger = await lastOf(db, 'ADJUST');
    expect(ledger.tx!.reason).toBe('Found a bag');
    expect(ledger.entries).toEqual([
      { batch_id: X, signed_quantity_milli: -2000 },
      { batch_id: X, signed_quantity_milli: 1500 },
    ]);
    expect(ledger.log).toEqual([
      {
        entity_type: 'stock_transaction',
        action: 'stock_transaction.adjust',
        fields: '["batchId","change","reason"]',
      },
      {
        entity_type: 'stock_transaction',
        action: 'stock_transaction.adjust',
        fields: '["batchId","change","reason"]',
      },
    ]);
  });

  it('adjusts an emptied batch back up', async () => {
    const { inventory, item, A } = await setupStock();
    await inventory.use({ itemId: item.id, quantity: 3, batchId: A });
    const result = await inventory.adjust({
      itemId: item.id,
      batchId: A,
      change: 3,
      reason: 'Miscounted',
    });
    expect(balances(result)).toEqual({ A: 3, X: 5 });
  });

  it('refuses an adjustment below zero', async () => {
    const { inventory, db, item, A } = await setupStock();
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.adjust({ itemId: item.id, batchId: A, change: -3.5, reason: 'Recount' }),
    );
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(NOT_ENOUGH_STOCK_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('refuses an adjustment over the most a batch can hold', async () => {
    const { inventory, db, ownerId, item } = await setupStock();
    const full = await addBatch(db, ownerId, item.id, { quantityMilli: 999_999_999_999 });
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.adjust({ itemId: item.id, batchId: full, change: '0.001', reason: 'Recount' }),
    );
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(BATCH_LIMIT_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('reports every field error together', async () => {
    const { inventory, db, item, A } = await setupStock();
    const pills = await inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 10,
    });
    const opening = (await inventory.get(pills.id)).batches[0]!.id;
    const before = await ledgerCounts(db);
    const both = await rejection(
      inventory.adjust({ itemId: item.id, batchId: A, change: '0', reason: '' }),
    );
    expect(fieldsOf(both)).toEqual({
      change: ['Enter a change other than 0.'],
      reason: [REASON_ERROR],
    });
    for (const change of ['-0', '--1', '+ 1', 'abc']) {
      const error = await rejection(
        inventory.adjust({ itemId: item.id, batchId: A, change, reason: 'Recount' }),
      );
      expect(Object.keys(fieldsOf(error)), change).toEqual(['change']);
    }
    const half = await rejection(
      inventory.adjust({ itemId: pills.id, batchId: opening, change: '-0.5', reason: 'Split' }),
    );
    expect(fieldsOf(half)).toEqual({
      change: ['This unit counts whole items. Enter a whole number.'],
    });
    expect(await ledgerCounts(db)).toEqual(before);
  });
});

describe('inventory: dispose and adjust reach only what they may', () => {
  it("answers not found for what it can't reach", async () => {
    const { inventory, db, ownerId, item, A } = await setupStock();
    const other = await addOtherOwnerItem(db);
    const treats = await inventory.create({ name: 'Treats', category: 'FOOD', unit: 'GRAM' });
    const theirBatch = await addBatch(db, ownerId, treats.id, { quantityMilli: 1000 });
    const archived = await inventory.create({
      name: 'Old',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 5,
    });
    const archivedBatch = (await inventory.get(archived.id)).batches[0]!.id;
    await db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [
        NOW.toISOString(),
        archived.id,
      ]),
    );
    const before = await ledgerCounts(db);
    const targets: [string, string][] = [
      ['01900000-0000-7000-8000-00000000ffff', A],
      ['not-an-id', A],
      [other.itemId, A],
      [archived.id, archivedBatch],
      [item.id, theirBatch],
      [item.id, 'not-an-id'],
    ];
    for (const [itemId, batchId] of targets) {
      const disposed = await rejection(
        inventory.dispose({ itemId, batchId, quantity: 1, reason: 'Spilled' }),
      );
      expect(disposed.code, `${itemId} ${batchId}`).toBe(ErrorCode.NOT_FOUND);
      const adjusted = await rejection(
        inventory.adjust({ itemId, batchId, change: 1, reason: 'Recount' }),
      );
      expect(adjusted.code, `${itemId} ${batchId}`).toBe(ErrorCode.NOT_FOUND);
    }
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('checks the shape first', async () => {
    const { inventory, item, A } = await setupStock();
    expect(
      fieldsOf(await rejection(inventory.dispose({ itemId: item.id, batchId: A } as never))),
    ).toEqual({ quantity: [REQUIRED], reason: [REQUIRED] });
    expect(
      fieldsOf(
        await rejection(
          inventory.adjust({
            itemId: item.id,
            batchId: A,
            change: true,
            reason: 1,
            quantity: 1,
          } as never),
        ),
      ),
    ).toEqual({ change: [INVALID], reason: [INVALID], quantity: [NOT_ALLOWED] });
    expect(fieldsOf(await rejection(inventory.adjust({} as never)))).toEqual({
      itemId: [REQUIRED],
      batchId: [REQUIRED],
      change: [REQUIRED],
      reason: [REQUIRED],
    });
  });
});

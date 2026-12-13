import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { EXPIRED_RESTOCK_MESSAGE, createInventoryRepository } from './inventory-repository';
import {
  NOW,
  addOtherOwnerItem,
  fieldsOf,
  rejection,
  setupInventory,
} from './inventory-test-setup';

// NOW is 2026-12-11T02:00:00Z and the owner lives in Asia/Manila: today is 2026-12-11.

type Setup = Awaited<ReturnType<typeof setupInventory>>;

async function setupFood() {
  const data = await setupInventory();
  const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
  return { ...data, item };
}

const counts = (db: Setup['db']) =>
  db.read(async (c) => {
    const out: Record<string, number> = {};
    for (const t of ['stock_batches', 'stock_transactions', 'stock_entries', 'change_log']) {
      out[t] = (await c.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`))!.n;
    }
    return out;
  });

describe('inventory: restock', () => {
  it('adds a batch, a RESTOCK transaction and its entry in one write', async () => {
    const { inventory, db, item, ownerId } = await setupFood();
    const result = await inventory.restock({
      itemId: item.id,
      quantity: '250.5',
      batchLabel: ' Lot 7 ',
      expiresOn: '2027-01-31',
    });
    expect(result).toEqual({
      ...item,
      physicalQuantity: 250.5,
      usableQuantity: 250.5,
      batches: [
        {
          id: expect.any(String),
          batchLabel: 'Lot 7',
          expiresOn: '2027-01-31',
          remainingQuantity: 250.5,
          status: 'USABLE',
        },
      ],
    });
    expect(result.version).toBe(1);
    expect(result.updatedAt).toBe(item.updatedAt);
    expect(await inventory.get(item.id)).toEqual(result);

    const ledger = await db.read(async (c) => ({
      transaction: await c.get<{ id: string; request_key: string }>(
        `SELECT id, owner_id, type, reason, pet_id, prescription_id, request_key, recorded_at
         FROM stock_transactions WHERE type = 'RESTOCK'`,
      ),
      entries: await c.all(
        `SELECT owner_id, transaction_type, batch_id, signed_quantity_milli FROM stock_entries
         WHERE transaction_type = 'RESTOCK'`,
      ),
      log: await c.all(
        `SELECT owner_id, entity_type, entity_id, entity_version, action, fields FROM change_log
         WHERE action = 'stock_transaction.restock'`,
      ),
    }));
    const txId = ledger.transaction!.id;
    expect(ledger.transaction).toEqual({
      id: txId,
      owner_id: ownerId,
      type: 'RESTOCK',
      reason: null,
      pet_id: null,
      prescription_id: null,
      request_key: txId,
      recorded_at: NOW.toISOString(),
    });
    expect(ledger.entries).toEqual([
      {
        owner_id: ownerId,
        transaction_type: 'RESTOCK',
        batch_id: result.batches[0]!.id,
        signed_quantity_milli: 250_500,
      },
    ]);
    expect(ledger.log).toEqual([
      {
        owner_id: ownerId,
        entity_type: 'stock_transaction',
        entity_id: txId,
        entity_version: 1,
        action: 'stock_transaction.restock',
        fields: '["quantity","batchLabel","expiresOn"]',
      },
    ]);
  });

  it('makes a new batch every time, even with the same label', async () => {
    const { inventory, item } = await setupFood();
    await inventory.restock({ itemId: item.id, quantity: 1, batchLabel: 'Lot 7' });
    const second = await inventory.restock({ itemId: item.id, quantity: 2, batchLabel: 'Lot 7' });
    expect(second.batches.map((b) => [b.batchLabel, b.remainingQuantity])).toEqual([
      ['Lot 7', 1],
      ['Lot 7', 2],
    ]);
    expect(second.physicalQuantity).toBe(3);
  });

  it('records stock with no expiry as unknown and usable', async () => {
    const { inventory, db, item } = await setupFood();
    const result = await inventory.restock({ itemId: item.id, quantity: 3 });
    expect(result.batches[0]).toMatchObject({ expiresOn: null, status: 'UNKNOWN_EXPIRY' });
    expect(result.usableQuantity).toBe(3);
    const log = await db.read((c) =>
      c.get<{ fields: string }>(
        "SELECT fields FROM change_log WHERE action = 'stock_transaction.restock'",
      ),
    );
    expect(log!.fields).toBe('["quantity"]');
  });

  it('asks for confirmation before recording expired stock', async () => {
    const { inventory, db, item } = await setupFood();
    const before = await counts(db);
    const e = await rejection(
      inventory.restock({ itemId: item.id, quantity: 4, expiresOn: '2026-12-10' }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({ expiresOn: [EXPIRED_RESTOCK_MESSAGE] });
    expect(await counts(db)).toEqual(before);

    const saved = await inventory.restock({
      itemId: item.id,
      quantity: 4,
      expiresOn: '2026-12-10',
      confirmExpired: true,
    });
    expect(saved.batches[0]).toMatchObject({ expiresOn: '2026-12-10', status: 'EXPIRED' });
    expect(saved.physicalQuantity).toBe(4);
    expect(saved.usableQuantity).toBe(0);
  });

  it('accepts today’s date without confirmation', async () => {
    const { inventory, item } = await setupFood();
    const result = await inventory.restock({
      itemId: item.id,
      quantity: 1,
      expiresOn: '2026-12-11',
    });
    expect(result.batches[0]!.status).toBe('USABLE');
  });

  it('judges a restock’s expiry by the owner’s date, not UTC', async () => {
    const { db, deps, ownerId, item } = await setupFood();
    // 12 Dec in Manila, still 11 Dec in UTC: an 11 Dec batch has already expired for the owner.
    const later = createInventoryRepository(
      db,
      { ...deps, now: () => new Date('2026-12-11T17:00:00Z') },
      ownerId,
    );
    const e = await rejection(
      later.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-11' }),
    );
    expect(fieldsOf(e)).toEqual({ expiresOn: [EXPIRED_RESTOCK_MESSAGE] });
    const today = await later.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-12' });
    expect(today.batches[0]!.status).toBe('USABLE');
  });

  it('ignores the confirmation for a date that has not passed', async () => {
    const { inventory, item } = await setupFood();
    const dated = await inventory.restock({
      itemId: item.id,
      quantity: 1,
      expiresOn: '2027-01-01',
      confirmExpired: true,
    });
    expect(dated.batches[0]!.status).toBe('USABLE');
    const undated = await inventory.restock({ itemId: item.id, quantity: 1, confirmExpired: true });
    expect(undated.batches.map((b) => b.status)).toEqual(['USABLE', 'UNKNOWN_EXPIRY']);
    expect(undated.usableQuantity).toBe(2);
  });

  it('treats a blank label as none', async () => {
    const { inventory, item } = await setupFood();
    await inventory.restock({ itemId: item.id, quantity: 1, batchLabel: '  ' });
    const result = await inventory.restock({ itemId: item.id, quantity: 1, batchLabel: null });
    expect(result.batches.map((b) => b.batchLabel)).toEqual([null, null]);
  });

  it('reports every field error together and writes nothing', async () => {
    const { inventory, db, item } = await setupFood();
    const before = await counts(db);
    const e = await rejection(
      inventory.restock({
        itemId: item.id,
        quantity: 0,
        batchLabel: 'x'.repeat(101),
        expiresOn: '2026-02-30',
      }),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({
      quantity: ['Enter a quantity greater than 0.'],
      batchLabel: ['Enter a label of 1–100 characters.'],
      expiresOn: ['Enter a valid date.'],
    });
    expect(await counts(db)).toEqual(before);

    const tabs = await inventory.create({ name: 'Pills', category: 'MEDICATION', unit: 'TABLET' });
    const whole = await rejection(inventory.restock({ itemId: tabs.id, quantity: '1.5' }));
    expect(fieldsOf(whole)).toEqual({
      quantity: ['This unit counts whole items. Enter a whole number.'],
    });
  });

  it('checks the shape first', async () => {
    const { inventory } = await setupFood();
    const e = await rejection(
      inventory.restock({ extra: 1, confirmExpired: 'yes', expiresOn: 5, batchLabel: 3 } as never),
    );
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({
      itemId: [REQUIRED],
      quantity: [REQUIRED],
      batchLabel: [INVALID],
      expiresOn: [INVALID],
      confirmExpired: [INVALID],
      extra: [NOT_ALLOWED],
    });
    const quantity = await rejection(inventory.restock({ itemId: 'x', quantity: true } as never));
    expect(fieldsOf(quantity)).toEqual({ quantity: [INVALID] });
  });

  it('hides items that are not reachable and writes nothing', async () => {
    const { inventory, db } = await setupFood();
    const other = await addOtherOwnerItem(db);
    const archived = await inventory.create({ name: 'Old', category: 'SUPPLY', unit: 'PIECE' });
    await db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [
        NOW.toISOString(),
        archived.id,
      ]),
    );
    const before = await counts(db);
    for (const itemId of [
      'not-a-uuid',
      '01900000-0000-7000-8000-0000000000ff',
      other.itemId,
      archived.id,
    ]) {
      const e = await rejection(inventory.restock({ itemId, quantity: 1 }));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
    }
    expect(await counts(db)).toEqual(before);
    const theirs = await db.read((c) =>
      c.get<{ remaining_milli: number }>(
        'SELECT remaining_milli FROM stock_batches WHERE item_id = ?',
        [other.itemId],
      ),
    );
    expect(theirs!.remaining_milli).toBe(5000);
  });
});

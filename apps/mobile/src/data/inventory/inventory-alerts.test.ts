import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { createInventoryRepository } from './inventory-repository';
import { alertRows, rejection, setupInventory } from './inventory-test-setup';

type Setup = Awaited<ReturnType<typeof setupInventory>>;

/** The repository with the clock at `iso`. */
const at = (data: Setup, iso: string) =>
  createInventoryRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);

const pills = (data: Setup, initialQuantity: number, lowStockThreshold?: number) =>
  data.inventory.create({
    name: 'Pills',
    category: 'MEDICATION',
    unit: 'TABLET',
    initialQuantity,
    lowStockThreshold,
  });

const lastOf = async (data: Setup, itemId: string, type: string) =>
  (await data.inventory.activity({ itemId })).data.find((e) => e.type === type)!.id;

const changeLogCount = (db: Database) =>
  db.read(async (c) => (await c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'))!.n);

describe('inventory alerts (IN-04)', () => {
  it('opens one low-stock episode when a use reaches the threshold', async () => {
    const data = await setupInventory();
    const item = await pills(data, 10, 5);
    expect(await alertRows(data.db)).toEqual([]);
    await data.inventory.use({ itemId: item.id, quantity: 5 });
    expect(await alertRows(data.db)).toEqual([
      { item_id: item.id, batch_id: null, type: 'LOW_STOCK', episode_number: 1, resolved_at: null },
    ]);
    await data.inventory.use({ itemId: item.id, quantity: 1 });
    expect(await alertRows(data.db)).toHaveLength(1);
  });

  it('resolves the episode when a restock lifts stock above the threshold, and opens the next on the next drop', async () => {
    const data = await setupInventory();
    const item = await pills(data, 4, 5);
    await data.inventory.restock({ itemId: item.id, quantity: 10 });
    await data.inventory.use({ itemId: item.id, quantity: 10 });
    const rows = await alertRows(data.db);
    expect(rows.map((r) => [r.episode_number, r.resolved_at])).toEqual([
      [1, '2026-12-11T02:00:00.000Z'],
      [2, null],
    ]);
  });

  it('resolves the episode when a reversal lifts stock above the threshold', async () => {
    const data = await setupInventory();
    const item = await pills(data, 10, 5);
    await data.inventory.use({ itemId: item.id, quantity: 6 });
    await data.inventory.reverse({
      itemId: item.id,
      transactionId: await lastOf(data, item.id, 'USE'),
    });
    const rows = await alertRows(data.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.resolved_at).not.toBeNull();
  });

  it('opens an episode when create starts at or below the threshold', async () => {
    const data = await setupInventory();
    const item = await pills(data, 5, 5);
    expect(await alertRows(data.db)).toMatchObject([{ item_id: item.id, type: 'LOW_STOCK' }]);
  });

  it('opens an episode when update sets a threshold above the stock, and resolves it when cleared', async () => {
    const data = await setupInventory();
    const item = await pills(data, 5);
    await data.inventory.update({ id: item.id, version: 1, lowStockThreshold: 8 });
    expect(await alertRows(data.db)).toMatchObject([{ type: 'LOW_STOCK', resolved_at: null }]);
    await data.inventory.update({ id: item.id, version: 2, lowStockThreshold: null });
    expect((await alertRows(data.db))[0]!.resolved_at).not.toBeNull();
  });

  it('keeps the open episode when the threshold changes while still low', async () => {
    const data = await setupInventory();
    const item = await pills(data, 4, 5);
    await data.inventory.update({ id: item.id, version: 1, lowStockThreshold: 6 });
    expect(await alertRows(data.db)).toMatchObject([{ episode_number: 1, resolved_at: null }]);
  });

  it('opens nothing without a threshold', async () => {
    const data = await setupInventory();
    const item = await pills(data, 0);
    await data.inventory.restock({ itemId: item.id, quantity: 1 });
    await data.inventory.use({ itemId: item.id, quantity: 1 });
    expect(await alertRows(data.db)).toEqual([]);
  });

  it('opens an expiring alert for a batch within the lead', async () => {
    const data = await setupInventory();
    const item = await pills(data, 0);
    await data.inventory.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-19' });
    await data.inventory.restock({ itemId: item.id, quantity: 1 });
    expect(await alertRows(data.db)).toEqual([]);
    const detail = await data.inventory.restock({
      itemId: item.id,
      quantity: 1,
      expiresOn: '2026-12-18',
    });
    const soon = detail.batches.find((b) => b.expiresOn === '2026-12-18')!;
    expect(await alertRows(data.db)).toEqual([
      {
        item_id: item.id,
        batch_id: soon.id,
        type: 'EXPIRING',
        episode_number: 1,
        resolved_at: null,
      },
    ]);
  });

  it('treats a batch dated today as expiring, and expired the next day', async () => {
    const data = await setupInventory();
    const item = await pills(data, 0);
    const detail = await data.inventory.restock({
      itemId: item.id,
      quantity: 2,
      expiresOn: '2026-12-11',
    });
    const batchId = detail.batches[0]!.id;
    expect(await alertRows(data.db)).toMatchObject([{ batch_id: batchId, type: 'EXPIRING' }]);
    // 00:00 on 12 Dec in Manila.
    await at(data, '2026-12-11T16:00:00Z').restock({ itemId: item.id, quantity: 1 });
    expect(await alertRows(data.db)).toEqual([
      {
        item_id: item.id,
        batch_id: batchId,
        type: 'EXPIRING',
        episode_number: 1,
        resolved_at: '2026-12-11T16:00:00.000Z',
      },
      {
        item_id: item.id,
        batch_id: batchId,
        type: 'EXPIRED',
        episode_number: 1,
        resolved_at: null,
      },
    ]);
  });

  it('opens only an expired alert for an already expired restock', async () => {
    const data = await setupInventory();
    const item = await pills(data, 0);
    await data.inventory.restock({
      itemId: item.id,
      quantity: 1,
      expiresOn: '2026-12-10',
      confirmExpired: true,
    });
    expect(await alertRows(data.db)).toMatchObject([{ type: 'EXPIRED', resolved_at: null }]);
  });

  it('resolves batch alerts when the batch is emptied, and never reopens them', async () => {
    const data = await setupInventory();
    const item = await pills(data, 0);
    const detail = await data.inventory.restock({
      itemId: item.id,
      quantity: 3,
      expiresOn: '2026-12-10',
      confirmExpired: true,
    });
    await data.inventory.dispose({
      itemId: item.id,
      batchId: detail.batches[0]!.id,
      quantity: 3,
      reason: 'Expired',
    });
    expect(await alertRows(data.db)).toMatchObject([
      { type: 'EXPIRED', resolved_at: '2026-12-11T02:00:00.000Z' },
    ]);
    await data.inventory.reverse({
      itemId: item.id,
      transactionId: await lastOf(data, item.id, 'DISPOSE'),
    });
    expect(await alertRows(data.db)).toMatchObject([
      { type: 'EXPIRED', resolved_at: '2026-12-11T02:00:00.000Z' },
    ]);
  });

  it('keeps an expiring alert open when the lead changes', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      expiryLeadDays: 30,
    });
    await data.inventory.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-30' });
    expect(await alertRows(data.db)).toMatchObject([{ type: 'EXPIRING', resolved_at: null }]);
    await data.inventory.update({ id: item.id, version: 1, expiryLeadDays: 7 });
    expect(await alertRows(data.db)).toMatchObject([{ type: 'EXPIRING', resolved_at: null }]);
    expect((await data.inventory.get(item.id)).batches[0]!.expiresSoon).toBe(false);
  });

  it('counts a shared supply once', async () => {
    const data = await setupInventory();
    await data.inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      petIds: [data.rex.id, data.mochi.id],
      lowStockThreshold: 1,
    });
    expect(await alertRows(data.db)).toHaveLength(1);
  });

  it('writes nothing when the write fails', async () => {
    const data = await setupInventory();
    const item = await pills(data, 10);
    // A threshold set behind the repository's back: any refresh would open an episode.
    await data.db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET low_stock_threshold_milli = 20000 WHERE id = ?', [item.id]),
    );
    const e = await rejection(data.inventory.use({ itemId: item.id, quantity: 50 }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    const bad = await rejection(
      data.inventory.create({
        name: 'Pills',
        category: 'MEDICATION',
        unit: 'KILO',
        lowStockThreshold: 5,
      } as never),
    );
    expect(bad.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(await alertRows(data.db)).toEqual([]);
  });

  it('writes no change-log row for an alert', async () => {
    const data = await setupInventory();
    const item = await pills(data, 10, 5);
    const before = await changeLogCount(data.db);
    await data.inventory.use({ itemId: item.id, quantity: 5 });
    expect(await alertRows(data.db)).toHaveLength(1);
    expect(await changeLogCount(data.db)).toBe(before + 1);
  });

  it('refreshes alerts on adjust', async () => {
    const data = await setupInventory();
    const item = await pills(data, 10, 5);
    const { batches } = await data.inventory.get(item.id);
    await data.inventory.adjust({
      itemId: item.id,
      batchId: batches[0]!.id,
      change: '-5',
      reason: 'Counted',
    });
    expect(await alertRows(data.db)).toMatchObject([{ type: 'LOW_STOCK', resolved_at: null }]);
  });
});

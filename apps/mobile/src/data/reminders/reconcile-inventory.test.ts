import { describe, expect, it } from 'vitest';
import type { TableName } from '../database';
import {
  addBatch,
  addOtherOwnerItem,
  alertRows,
  setupInventory,
} from '../inventory/inventory-test-setup';
import { openTestData } from '../testing/test-data';
import { createRemindersRepository } from './reminders-repository';

type Data = Pick<Awaited<ReturnType<typeof setupInventory>>, 'db' | 'deps' | 'ownerId'>;

/** The reminder pass with the clock at `iso`. */
const passAt = (data: Data, iso: string) =>
  createRemindersRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);

describe('reminder pass: stock alerts (IN-04)', () => {
  it('opens an expiring alert when the date reaches the lead', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    await data.inventory.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-25' });
    expect(await alertRows(data.db)).toEqual([]);
    await passAt(data, '2026-12-18T02:00:00Z').reconcile();
    expect(await alertRows(data.db)).toMatchObject([
      { item_id: item.id, type: 'EXPIRING', resolved_at: null },
    ]);
  });

  it('opens an expired alert and resolves the expiring one the day after expiry', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    await data.inventory.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-25' });
    await passAt(data, '2026-12-18T02:00:00Z').reconcile();
    await passAt(data, '2026-12-26T02:00:00Z').reconcile();
    expect(await alertRows(data.db)).toMatchObject([
      { type: 'EXPIRING', resolved_at: '2026-12-26T02:00:00.000Z' },
      { type: 'EXPIRED', resolved_at: null },
    ]);
  });

  it('opens a low-stock episode when a batch expiry drops usable stock', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      lowStockThreshold: 5,
    });
    await data.inventory.restock({ itemId: item.id, quantity: 10, expiresOn: '2026-12-12' });
    const lowRows = async () => (await alertRows(data.db)).filter((r) => r.type === 'LOW_STOCK');
    // The empty opening batch made the supply low on create; the restock resolved it.
    expect(await lowRows()).toMatchObject([{ episode_number: 1 }]);
    await passAt(data, '2026-12-13T02:00:00Z').reconcile();
    expect(await lowRows()).toMatchObject([
      { episode_number: 1, resolved_at: '2026-12-11T02:00:00.000Z' },
      { episode_number: 2, resolved_at: null },
    ]);
  });

  it("leaves another owner's supplies alone", async () => {
    const data = await setupInventory();
    const other = await addOtherOwnerItem(data.db);
    await data.db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET low_stock_threshold_milli = 10000 WHERE id = ?', [
        other.itemId,
      ]),
    );
    const mine = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    // Added behind the repository's back, so only the pass can raise its alert.
    await addBatch(data.db, data.ownerId, mine.id, { quantityMilli: 1, expiresOn: '2026-12-12' });
    await passAt(data, '2026-12-11T03:00:00Z').reconcile();
    expect(await alertRows(data.db)).toMatchObject([{ item_id: mine.id, type: 'EXPIRING' }]);
  });

  it('does nothing before profile setup', async () => {
    const data = await openTestData({ now: new Date('2026-12-11T02:00:00Z') });
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    await addBatch(data.db, data.ownerId, item.id, { quantityMilli: 1, expiresOn: '2026-12-01' });
    await data.reminders.reconcile();
    expect(await alertRows(data.db)).toEqual([]);
  });

  it("judges alerts by the pass's own clock reading", async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    await addBatch(data.db, data.ownerId, item.id, { quantityMilli: 1, expiresOn: '2026-12-11' });
    // The pass starts at 23:59:59.999 on 11 Dec in Manila; any later reading is past midnight.
    let reads = 0;
    const clock = () =>
      new Date(reads++ === 0 ? '2026-12-11T15:59:59.999Z' : '2026-12-11T16:00:00.000Z');
    await createRemindersRepository(
      data.db,
      { ...data.deps, now: clock },
      data.ownerId,
    ).reconcile();
    expect(await alertRows(data.db)).toMatchObject([{ type: 'EXPIRING', resolved_at: null }]);
  });

  it('tells watchers of inventory_alerts', async () => {
    const data = await setupInventory();
    const seen: ReadonlySet<TableName>[] = [];
    data.db.subscribe((tables) => seen.push(tables));
    await data.reminders.reconcile();
    expect(seen.some((tables) => tables.has('inventory_alerts'))).toBe(true);
  });
});

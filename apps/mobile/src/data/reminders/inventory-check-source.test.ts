import { describe, expect, it } from 'vitest';
import {
  NOW,
  addOtherOwnerItem,
  setupInventory,
  supplyReminders,
} from '../inventory/inventory-test-setup';
import { createRemindersRepository } from './reminders-repository';
import { inventoryAlertKey } from './inventory-source';

type Data = Awaited<ReturnType<typeof setupInventory>>;

const passAt = (data: Data, iso: string) =>
  createRemindersRepository(
    data.db,
    { ...data.deps, now: () => new Date(iso) },
    data.ownerId,
  ).reconcile();

/** After the first reminder time (09:00 Manila on 12 Dec). */
const DELIVERED = '2026-12-12T01:01:00Z';

async function lowSupply(data: Data, initialQuantity = 3) {
  const item = await data.inventory.create({
    name: 'Pills',
    category: 'MEDICATION',
    unit: 'TABLET',
    initialQuantity,
    lowStockThreshold: 5,
  });
  await passAt(data, NOW.toISOString());
  const [row] = await supplyReminders(data.db);
  return { item, occurrenceId: row!.id };
}

describe('reminders.checkSource: stock alerts (RM-02-IN)', () => {
  it('opens the supply while the alert is open', async () => {
    const data = await setupInventory();
    const { item, occurrenceId } = await lowSupply(data);
    expect(await data.reminders.checkSource(occurrenceId)).toEqual({
      available: true,
      kind: 'INVENTORY',
      itemId: item.id,
    });
  });

  it('still opens the supply after the alert resolved', async () => {
    const data = await setupInventory();
    const { item, occurrenceId } = await lowSupply(data);
    await passAt(data, DELIVERED);
    await data.inventory.restock({ itemId: item.id, quantity: 10 });
    await passAt(data, '2026-12-12T01:02:00Z');
    expect(await data.reminders.checkSource(occurrenceId)).toEqual({
      available: true,
      kind: 'INVENTORY',
      itemId: item.id,
    });
  });

  it('is unavailable once the supply is archived', async () => {
    const data = await setupInventory();
    const { item, occurrenceId } = await lowSupply(data, 0);
    await passAt(data, DELIVERED);
    await data.inventory.archive({ id: item.id, version: item.version });
    expect(await data.reminders.checkSource(occurrenceId)).toEqual({ available: false });
  });

  it('is unavailable for a canceled reminder', async () => {
    const data = await setupInventory();
    const { item, occurrenceId } = await lowSupply(data);
    await data.inventory.restock({ itemId: item.id, quantity: 10 });
    await passAt(data, '2026-12-11T02:01:00Z');
    expect(await data.reminders.checkSource(occurrenceId)).toEqual({ available: false });
  });

  it("is unavailable for unknown, malformed or another owner's IDs", async () => {
    const data = await setupInventory();
    const other = await addOtherOwnerItem(data.db);
    const alertId = '01900000-0000-7000-8000-0000000000d1';
    const scheduleId = '01900000-0000-7000-8000-0000000000d2';
    const theirs = '01900000-0000-7000-8000-0000000000d3';
    const at = NOW.toISOString();
    await data.db.write(
      ['inventory_alerts', 'reminder_schedules', 'reminder_occurrences'],
      async (c) => {
        await c.run(
          `INSERT INTO inventory_alerts (id, owner_id, item_id, type, episode_number, opened_at,
             created_at, updated_at) VALUES (?, ?, ?, 'LOW_STOCK', 1, ?, ?, ?)`,
          [alertId, other.ownerId, other.itemId, at, at, at],
        );
        await c.run(
          `INSERT INTO reminder_schedules (id, owner_id, inventory_alert_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          [scheduleId, other.ownerId, alertId, at, at],
        );
        await c.run(
          `INSERT INTO reminder_occurrences (id, owner_id, schedule_id, schedule_version,
             occurrence_key, trigger_at_utc, state, available_at, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, 'AVAILABLE', ?, ?, ?)`,
          [theirs, other.ownerId, scheduleId, inventoryAlertKey(alertId), at, at, at, at],
        );
      },
    );
    for (const id of [crypto.randomUUID(), 'nope', theirs]) {
      expect(await data.reminders.checkSource(id)).toEqual({ available: false });
    }
  });
});

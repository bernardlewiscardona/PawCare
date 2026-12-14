import { describe, expect, it } from 'vitest';
import { createInventoryRepository } from '../inventory/inventory-repository';
import {
  NOW,
  addOtherOwnerItem,
  setupInventory,
  supplyReminders,
} from '../inventory/inventory-test-setup';
import { openReadyTestData } from '../testing/test-data';
import { createRemindersRepository } from './reminders-repository';

type Data = Awaited<ReturnType<typeof setupInventory>>;
type Base = Pick<Data, 'db' | 'deps' | 'ownerId'>;

/** 09:00 Manila on 12 Dec: the first delivery time after an alert opened at NOW (10:00). */
const NEXT_MORNING = '2026-12-12T01:00:00.000Z';
const AFTER_NEXT_MORNING = '2026-12-12T01:01:00.000Z';

const clockAt = (data: Base, iso: string) => ({ ...data.deps, now: () => new Date(iso) });
const remindersAt = (data: Base, iso: string) =>
  createRemindersRepository(data.db, clockAt(data, iso), data.ownerId);
const passAt = (data: Base, iso: string) => remindersAt(data, iso).reconcile();
const inventoryAt = (data: Base, iso: string) =>
  createInventoryRepository(data.db, clockAt(data, iso), data.ownerId);

/** A supply that is low from creation: 3 tablets against a threshold of 5. */
const lowSupply = (
  data: Pick<Data, 'inventory'>,
  extra: Partial<Parameters<Data['inventory']['create']>[0]> = {},
) =>
  data.inventory.create({
    name: 'Pills',
    category: 'MEDICATION',
    unit: 'TABLET',
    initialQuantity: 3,
    lowStockThreshold: 5,
    ...extra,
  });

describe('reminder pass: stock alert reminders (RM-02-IN)', () => {
  it('reminds of a low-stock alert at the next delivery time after it opened', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    const rows = await supplyReminders(data.db);
    expect(rows).toEqual([
      expect.objectContaining({
        alert_type: 'LOW_STOCK',
        occurrence_key: `inventory-alert:${rows[0]!.alert_id}`,
        trigger_at_utc: NEXT_MORNING,
        state: 'PENDING',
      }),
    ]);
  });

  it('reminds the same day when the alert opens before the delivery time', async () => {
    const data = await openReadyTestData({ now: new Date('2026-12-11T00:30:00Z') });
    await lowSupply(data);
    await data.reminders.reconcile();
    expect(await supplyReminders(data.db)).toMatchObject([
      { trigger_at_utc: '2026-12-11T01:00:00.000Z', state: 'PENDING' },
    ]);
  });

  it('delivers it once', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    await passAt(data, AFTER_NEXT_MORNING);
    expect(await supplyReminders(data.db)).toMatchObject([
      { state: 'AVAILABLE', available_at: AFTER_NEXT_MORNING },
    ]);
    expect(await passAt(data, '2026-12-12T02:00:00Z')).toMatchObject({ added: 0 });
    expect(await supplyReminders(data.db)).toHaveLength(1);
  });

  it("one reminder each for a batch's expiring and expired alerts", async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    await data.inventory.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-15' });
    await passAt(data, NOW.toISOString());
    await passAt(data, AFTER_NEXT_MORNING);
    await passAt(data, '2026-12-16T02:00:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([
      { alert_type: 'EXPIRING', trigger_at_utc: NEXT_MORNING, state: 'AVAILABLE' },
      { alert_type: 'EXPIRED', trigger_at_utc: '2026-12-17T01:00:00.000Z', state: 'PENDING' },
    ]);
  });

  it('cancels the reminder when restocking resolves the alert first', async () => {
    const data = await setupInventory();
    const item = await lowSupply(data);
    await passAt(data, NOW.toISOString());
    await data.inventory.restock({ itemId: item.id, quantity: 10 });
    await passAt(data, '2026-12-11T02:01:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([{ state: 'CANCELED' }]);
  });

  it('cancels the reminder when emptying the batch resolves its alert first', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const restocked = await data.inventory.restock({
      itemId: item.id,
      quantity: 100,
      expiresOn: '2026-12-15',
    });
    const batch = restocked.batches.find((b) => b.expiresOn === '2026-12-15')!;
    await passAt(data, NOW.toISOString());
    await data.inventory.dispose({
      itemId: item.id,
      batchId: batch.id,
      quantity: 100,
      reason: 'Spoiled',
    });
    await passAt(data, '2026-12-11T02:01:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([
      { alert_type: 'EXPIRING', state: 'CANCELED' },
    ]);
  });

  it('swaps a pending expiring reminder for the expired one at midnight', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    await data.inventory.restock({ itemId: item.id, quantity: 1, expiresOn: '2026-12-11' });
    await passAt(data, NOW.toISOString());
    // 00:30 on 12 Dec in Manila: the batch expired at midnight.
    await passAt(data, '2026-12-11T16:30:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([
      { alert_type: 'EXPIRING', state: 'CANCELED' },
      { alert_type: 'EXPIRED', trigger_at_utc: NEXT_MORNING, state: 'PENDING' },
    ]);
  });

  it('shifts a delivery time skipped by a clock change to the next valid time', async () => {
    // 12:00 on 13 Mar 2027 in New York; clocks jump from 02:00 to 03:00 on 14 Mar.
    const data = await openReadyTestData({ now: new Date('2027-03-13T17:00:00Z') });
    const { version } = await data.owner.get();
    await data.owner.update({ version, timeZone: 'America/New_York' });
    const prefs = await data.reminderPreferences.get();
    await data.reminderPreferences.update({
      version: prefs.version,
      dateOnlyDeliveryTime: '02:30',
    });
    await lowSupply(data);
    await data.reminders.reconcile();
    expect(await supplyReminders(data.db)).toMatchObject([
      { trigger_at_utc: '2027-03-14T07:00:00.000Z', state: 'PENDING' },
    ]);
  });

  it('cancels the reminder when the supply is archived', async () => {
    const data = await setupInventory();
    const item = await lowSupply(data, { initialQuantity: 0 });
    await passAt(data, NOW.toISOString());
    await data.inventory.archive({ id: item.id, version: item.version });
    await passAt(data, '2026-12-11T02:01:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([{ state: 'CANCELED' }]);
  });

  it('still delivers a passed trigger after the alert resolves', async () => {
    const data = await setupInventory();
    const item = await lowSupply(data);
    await passAt(data, NOW.toISOString());
    const [row] = await supplyReminders(data.db);
    await remindersAt(data, NOW.toISOString()).recordHandoffs([row!.id]);
    await inventoryAt(data, '2026-12-12T01:30:00Z').restock({ itemId: item.id, quantity: 10 });
    await passAt(data, '2026-12-12T01:31:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([
      { state: 'AVAILABLE', available_at: NEXT_MORNING },
    ]);
  });

  it('gives a new low-stock episode its own reminder', async () => {
    const data = await setupInventory();
    const item = await lowSupply(data);
    await passAt(data, NOW.toISOString());
    await data.inventory.restock({ itemId: item.id, quantity: 10 });
    await passAt(data, NOW.toISOString());
    await data.inventory.use({ itemId: item.id, quantity: 9 });
    await passAt(data, NOW.toISOString());
    const rows = await supplyReminders(data.db);
    expect(rows).toMatchObject([{ state: 'CANCELED' }, { state: 'PENDING' }]);
    expect(rows[0]!.alert_id).not.toBe(rows[1]!.alert_id);
  });

  it('moves a pending reminder when the delivery time changes, either way', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    let { version } = await data.reminderPreferences.get();
    ({ version } = await data.reminderPreferences.update({
      version,
      dateOnlyDeliveryTime: '10:00',
    }));
    await passAt(data, NOW.toISOString());
    expect((await supplyReminders(data.db)).filter((r) => r.state === 'PENDING')).toMatchObject([
      { trigger_at_utc: '2026-12-12T02:00:00.000Z' },
    ]);
    await data.reminderPreferences.update({ version, dateOnlyDeliveryTime: '18:00' });
    await passAt(data, NOW.toISOString());
    expect((await supplyReminders(data.db)).filter((r) => r.state === 'PENDING')).toMatchObject([
      { trigger_at_utc: '2026-12-11T10:00:00.000Z' },
    ]);
  });

  it('never repeats a delivered reminder after a time change', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    await passAt(data, AFTER_NEXT_MORNING);
    const { version } = await data.reminderPreferences.get();
    await data.reminderPreferences.update({ version, dateOnlyDeliveryTime: '10:00' });
    await passAt(data, '2026-12-12T01:30:00Z');
    expect(await supplyReminders(data.db)).toMatchObject([{ state: 'AVAILABLE' }]);
  });

  it('follows a zone change', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    const { version } = await data.owner.get();
    await data.owner.update({ version, timeZone: 'Europe/London' });
    await passAt(data, NOW.toISOString());
    expect((await supplyReminders(data.db)).filter((r) => r.state === 'PENDING')).toMatchObject([
      { trigger_at_utc: '2026-12-11T09:00:00.000Z' },
    ]);
  });

  it('moves a pending reminder after a zone change made once its first time passed in the new zone', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    // 12:00Z: 09:00 London on 11 Dec has passed, so the next one is 12 Dec 09:00 London.
    const { version } = await data.owner.get();
    await data.owner.update({ version, timeZone: 'Europe/London' });
    await passAt(data, '2026-12-11T12:00:00Z');
    expect((await supplyReminders(data.db)).filter((r) => r.state === 'PENDING')).toMatchObject([
      { trigger_at_utc: '2026-12-12T09:00:00.000Z' },
    ]);
  });

  it('moves a pending reminder to a delivery time set between the alert opening and now', async () => {
    const data = await setupInventory();
    await lowSupply(data);
    await passAt(data, NOW.toISOString());
    // At 12:00 Manila the owner picks 11:00: today's 11:00 has passed, so tomorrow at 11:00.
    const { version } = await data.reminderPreferences.get();
    await data.reminderPreferences.update({ version, dateOnlyDeliveryTime: '11:00' });
    await passAt(data, '2026-12-11T04:00:00Z');
    expect((await supplyReminders(data.db)).filter((r) => r.state === 'PENDING')).toMatchObject([
      { trigger_at_utc: '2026-12-12T03:00:00.000Z' },
    ]);
  });

  it('one reminder for a supply shared by several pets', async () => {
    const data = await setupInventory();
    await lowSupply(data, { petIds: [data.rex.id, data.mochi.id] });
    await passAt(data, NOW.toISOString());
    expect(await supplyReminders(data.db)).toHaveLength(1);
  });

  it("ignores another owner's alerts", async () => {
    const data = await setupInventory();
    const other = await addOtherOwnerItem(data.db);
    // Their open alert, written directly: this owner's pass never refreshes their supplies.
    await data.db.write(['inventory_alerts'], (c) =>
      c.run(
        `INSERT INTO inventory_alerts (id, owner_id, item_id, type, episode_number, opened_at,
           created_at, updated_at) VALUES (?, ?, ?, 'LOW_STOCK', 1, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          other.ownerId,
          other.itemId,
          NOW.toISOString(),
          NOW.toISOString(),
          NOW.toISOString(),
        ],
      ),
    );
    const mine = await lowSupply(data);
    await passAt(data, NOW.toISOString());
    expect(await supplyReminders(data.db)).toMatchObject([{ item_id: mine.id }]);
    const owners = await data.db.read((c) =>
      c.all<{ owner_id: string }>('SELECT DISTINCT owner_id FROM reminder_schedules'),
    );
    expect(owners).toEqual([{ owner_id: data.ownerId }]);
  });
});

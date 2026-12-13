import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { NOT_ALLOWED, VERSION } from '../shape';
import { ARCHIVE_NOT_EMPTY_MESSAGE } from './inventory-repository';
import {
  NOW,
  addBatch,
  addOtherOwnerItem,
  alertRows,
  fieldsOf,
  ledgerCounts,
  rejection,
  setupInventory,
} from './inventory-test-setup';

const empty = (data: Awaited<ReturnType<typeof setupInventory>>, lowStockThreshold?: number) =>
  data.inventory.create({
    name: 'Pills',
    category: 'MEDICATION',
    unit: 'TABLET',
    lowStockThreshold,
  });

describe('inventory.archive (IN-04)', () => {
  it('archives an empty supply', async () => {
    const data = await setupInventory();
    const item = await empty(data, 0);
    const archived = await data.inventory.archive({ id: item.id, version: 1 });
    expect(archived).toMatchObject({
      archivedAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      version: 2,
      lowStock: false,
    });
    const log = await data.db.read((c) =>
      c.get<{ entity_version: number; action: string; fields: string }>(
        `SELECT entity_version, action, fields FROM change_log
         WHERE entity_type = 'inventory_item' ORDER BY rowid DESC LIMIT 1`,
      ),
    );
    expect(log).toEqual({
      entity_version: 2,
      action: 'inventory_item.archived',
      fields: '["archivedAt"]',
    });
  });

  it('refuses a supply that still has stock', async () => {
    expect(ARCHIVE_NOT_EMPTY_MESSAGE).toBe(
      'This supply still has stock. Use, dispose of or adjust it to 0 before archiving.',
    );
    const data = await setupInventory();
    const stocked = await data.inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 1,
    });
    const e = await rejection(data.inventory.archive({ id: stocked.id, version: 1 }));
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({ id: [ARCHIVE_NOT_EMPTY_MESSAGE] });

    // Only expired stock still counts: the owner disposes of it first.
    const expired = await empty(data);
    await addBatch(data.db, data.ownerId, expired.id, {
      quantityMilli: 1000,
      expiresOn: '2026-12-01',
    });
    const before = await ledgerCounts(data.db);
    const again = await rejection(data.inventory.archive({ id: expired.id, version: 1 }));
    expect(fieldsOf(again)).toEqual({ id: [ARCHIVE_NOT_EMPTY_MESSAGE] });
    expect(await ledgerCounts(data.db)).toEqual(before);
    expect((await data.inventory.get(expired.id)).archivedAt).toBeNull();
  });

  it("resolves the supply's open alerts", async () => {
    const data = await setupInventory();
    const item = await empty(data, 0);
    expect(await alertRows(data.db)).toMatchObject([{ type: 'LOW_STOCK', resolved_at: null }]);
    await data.inventory.archive({ id: item.id, version: 1 });
    expect(await alertRows(data.db)).toMatchObject([
      { type: 'LOW_STOCK', resolved_at: NOW.toISOString() },
    ]);
  });

  it("is not found for an unknown, malformed, another owner's or archived supply", async () => {
    const data = await setupInventory();
    const other = await addOtherOwnerItem(data.db);
    const item = await empty(data);
    await data.inventory.archive({ id: item.id, version: 1 });
    for (const id of [
      '01900000-0000-7000-8000-0000000000ff',
      'not-a-uuid',
      other.itemId,
      item.id,
    ]) {
      const e = await rejection(data.inventory.archive({ id, version: 2 }));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
      expect(e.details).toBeNull();
    }
  });

  it('checks the version before the stock', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 3,
    });
    const e = await rejection(data.inventory.archive({ id: item.id, version: 2 }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect((e.details as { current: { id: string } }).current.id).toBe(item.id);
  });

  it('refuses a bad shape', async () => {
    const data = await setupInventory();
    const item = await empty(data);
    expect(fieldsOf(await rejection(data.inventory.archive({ id: item.id } as never)))).toEqual({
      version: [VERSION],
    });
    expect(
      fieldsOf(
        await rejection(data.inventory.archive({ id: item.id, version: 1, reason: 'x' } as never)),
      ),
    ).toEqual({ reason: [NOT_ALLOWED] });
  });

  it('keeps history readable', async () => {
    const data = await setupInventory();
    const item = await empty(data);
    const rx = await data.prescriptions.create({
      petId: data.rex.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
      inventoryItemId: item.id,
    });
    await data.inventory.archive({ id: item.id, version: 1 });

    expect((await data.inventory.get(item.id)).archivedAt).toBe(NOW.toISOString());
    expect((await data.inventory.activity({ itemId: item.id })).data).toHaveLength(1);
    expect((await data.inventory.list()).data).toEqual([]);
    expect(
      (await rejection(data.inventory.update({ id: item.id, version: 2, name: 'X' }))).code,
    ).toBe(ErrorCode.NOT_FOUND);
    expect((await rejection(data.inventory.restock({ itemId: item.id, quantity: 1 }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
    expect((await data.prescriptions.get(rx.id)).inventoryItemId).toBe(item.id);
  });
});

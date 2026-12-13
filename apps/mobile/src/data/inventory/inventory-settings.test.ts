import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { INVALID } from '../shape';
import { EXPIRY_LEAD_MESSAGE } from './inventory-repository';
import { addBatch, fieldsOf, rejection, setupInventory } from './inventory-test-setup';

const itemLog = (db: Database) =>
  db.read((c) =>
    c.all<{ entity_version: number; action: string; fields: string }>(
      `SELECT entity_version, action, fields FROM change_log
       WHERE entity_type = 'inventory_item' ORDER BY rowid`,
    ),
  );

describe('inventory low-stock threshold and expiry lead (IN-04)', () => {
  it('starts with no threshold, a 7-day lead and not low', async () => {
    const { inventory } = await setupInventory();
    const item = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    expect(item).toMatchObject({
      lowStockThreshold: null,
      expiryLeadDays: 7,
      lowStock: false,
      archivedAt: null,
    });
  });

  it('takes a threshold as text or a number and a 30-day lead on create', async () => {
    const { inventory, db } = await setupInventory();
    const text = await inventory.create({
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 10,
      lowStockThreshold: '2.5',
      expiryLeadDays: 30,
    });
    expect(text).toMatchObject({ lowStockThreshold: 2.5, expiryLeadDays: 30, lowStock: false });
    const number = await inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      lowStockThreshold: 3,
    });
    expect(number).toMatchObject({ lowStockThreshold: 3, expiryLeadDays: 7 });
    expect((await itemLog(db))[0]!.fields).toBe(
      '["name","category","unit","petIds","lowStockThreshold","expiryLeadDays"]',
    );
  });

  it('is low when usable stock reaches the threshold', async () => {
    const { inventory } = await setupInventory();
    const base = { name: 'Pills', category: 'MEDICATION', unit: 'TABLET', initialQuantity: 5 };
    expect((await inventory.create({ ...base, lowStockThreshold: 5 } as never)).lowStock).toBe(
      true,
    );
    expect((await inventory.create({ ...base, lowStockThreshold: 4 } as never)).lowStock).toBe(
      false,
    );
  });

  it('treats a zero threshold as out of usable stock', async () => {
    const { inventory } = await setupInventory();
    const empty = await inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      lowStockThreshold: 0,
    });
    expect(empty.lowStock).toBe(true);
    const one = await inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 1,
      lowStockThreshold: 0,
    });
    expect(one.lowStock).toBe(false);
  });

  it('counts only usable stock', async () => {
    const { inventory, db, ownerId } = await setupInventory();
    const item = await inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      lowStockThreshold: 5,
    });
    await addBatch(db, ownerId, item.id, { quantityMilli: 10_000, expiresOn: '2026-12-10' });
    const read = await inventory.get(item.id);
    expect(read).toMatchObject({ physicalQuantity: 10, usableQuantity: 0, lowStock: true });
  });

  it("refuses a bad threshold with IN-01's messages", async () => {
    const { inventory } = await setupInventory();
    const cases: [unknown, string][] = [
      [-1, 'Enter a quantity of 0 or more.'],
      ['1.5', 'This unit counts whole items. Enter a whole number.'],
      ['1000000000', 'Enter a quantity up to 999,999,999.999.'],
      ['abc', 'Enter a quantity as a number.'],
    ];
    for (const [lowStockThreshold, message] of cases) {
      const e = await rejection(
        inventory.create({
          name: 'Pills',
          category: 'MEDICATION',
          unit: 'TABLET',
          lowStockThreshold,
        } as never),
      );
      expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(e)).toEqual({ lowStockThreshold: [message] });
    }
  });

  it('refuses a lead other than 7 or 30', async () => {
    const { inventory } = await setupInventory();
    const base = { name: 'Kibble', category: 'FOOD', unit: 'GRAM' };
    expect(
      fieldsOf(await rejection(inventory.create({ ...base, expiryLeadDays: 14 } as never))),
    ).toEqual({ expiryLeadDays: [EXPIRY_LEAD_MESSAGE] });
    expect(EXPIRY_LEAD_MESSAGE).toBe('Choose 7 or 30 days.');
    expect(
      fieldsOf(await rejection(inventory.create({ ...base, expiryLeadDays: '7' } as never))),
    ).toEqual({ expiryLeadDays: [INVALID] });
    expect(
      fieldsOf(
        await rejection(inventory.create({ ...base, name: ' ', expiryLeadDays: 14 } as never)),
      ),
    ).toEqual({
      name: ['Enter a name of 1–150 characters.'],
      expiryLeadDays: [EXPIRY_LEAD_MESSAGE],
    });
  });

  it('changes and clears the threshold on update', async () => {
    const { inventory, db } = await setupInventory();
    const item = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const set = await inventory.update({ id: item.id, version: 1, lowStockThreshold: 3 });
    expect(set).toMatchObject({ version: 2, lowStockThreshold: 3, lowStock: true });
    const cleared = await inventory.update({ id: item.id, version: 2, lowStockThreshold: null });
    expect(cleared).toMatchObject({ version: 3, lowStockThreshold: null, lowStock: false });
    expect((await itemLog(db)).slice(1)).toEqual([
      { entity_version: 2, action: 'inventory_item.updated', fields: '["lowStockThreshold"]' },
      { entity_version: 3, action: 'inventory_item.updated', fields: '["lowStockThreshold"]' },
    ]);
  });

  it('changes the lead on update', async () => {
    const { inventory, db } = await setupInventory();
    const item = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const lead = await inventory.update({ id: item.id, version: 1, expiryLeadDays: 30 });
    expect(lead).toMatchObject({ version: 2, expiryLeadDays: 30 });
    await inventory.update({ id: item.id, version: 2, name: 'Dry food', expiryLeadDays: 7 });
    expect((await itemLog(db)).slice(1).map((r) => r.fields)).toEqual([
      '["expiryLeadDays"]',
      '["name","expiryLeadDays"]',
    ]);
  });

  it('writes nothing when the same threshold and lead are resent', async () => {
    const { inventory, db } = await setupInventory();
    const item = await inventory.create({
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      lowStockThreshold: 3,
    });
    const same = await inventory.update({
      id: item.id,
      version: 1,
      lowStockThreshold: '3.000',
      expiryLeadDays: 7,
    });
    expect(same.version).toBe(1);
    expect(await itemLog(db)).toHaveLength(1);
  });

  it('checks the version before the threshold', async () => {
    const { inventory } = await setupInventory();
    const item = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const e = await rejection(inventory.update({ id: item.id, version: 9, lowStockThreshold: -1 }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
  });

  it('refuses a bad threshold or lead on update', async () => {
    const { inventory } = await setupInventory();
    const item = await inventory.create({ name: 'Pills', category: 'MEDICATION', unit: 'TABLET' });
    const e = await rejection(
      inventory.update({
        id: item.id,
        version: 1,
        lowStockThreshold: '0.5',
        expiryLeadDays: 1,
      } as never),
    );
    expect(fieldsOf(e)).toEqual({
      lowStockThreshold: ['This unit counts whole items. Enter a whole number.'],
      expiryLeadDays: [EXPIRY_LEAD_MESSAGE],
    });
    expect(
      fieldsOf(
        await rejection(
          inventory.update({ id: item.id, version: 1, lowStockThreshold: true } as never),
        ),
      ),
    ).toEqual({ lowStockThreshold: [INVALID] });
  });

  it('marks batches expiring within the lead', async () => {
    const { inventory, db, ownerId } = await setupInventory();
    const item = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const soon = await addBatch(db, ownerId, item.id, {
      quantityMilli: 1,
      expiresOn: '2026-12-18',
    });
    const later = await addBatch(db, ownerId, item.id, {
      quantityMilli: 1,
      expiresOn: '2026-12-19',
    });
    const undated = await addBatch(db, ownerId, item.id, { quantityMilli: 1 });
    const flags = async () =>
      Object.fromEntries((await inventory.get(item.id)).batches.map((b) => [b.id, b.expiresSoon]));
    expect(await flags()).toEqual({ [soon]: true, [later]: false, [undated]: false });
    await inventory.update({ id: item.id, version: 1, expiryLeadDays: 30 });
    expect(await flags()).toEqual({ [soon]: true, [later]: true, [undated]: false });
  });
});

import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { createPrescriptionRepository } from '../prescriptions/prescription-repository';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import {
  EXPIRED_BATCH_MESSAGE,
  NOT_ENOUGH_STOCK_MESSAGE,
  PET_NOT_LINKED_MESSAGE,
  PRESCRIPTION_NOT_LINKED_MESSAGE,
  PRESCRIPTION_OTHER_PET_MESSAGE,
} from './stock-movements';
import { createInventoryRepository } from './inventory-repository';
import {
  NOW,
  addBatch,
  addOtherOwnerItem,
  archivePet,
  fieldsOf,
  ledgerCounts,
  rejection,
  setupInventory,
  voidRecord,
} from './inventory-test-setup';

// NOW is 2026-12-11T02:00:00Z and the owner lives in Asia/Manila: today is 2026-12-11.

const at = (iso: string) => ({ createdAt: iso });

/** Kibble (GRAM), linked to Rex, with batches A, X (expired), B and U (no expiry). */
async function setupStock() {
  const data = await setupInventory();
  const item = await data.inventory.create({
    name: 'Kibble',
    category: 'FOOD',
    unit: 'GRAM',
    petIds: [data.rex.id],
  });
  const add = (quantityMilli: number, expiresOn?: string, label?: string) =>
    addBatch(data.db, data.ownerId, item.id, {
      quantityMilli,
      expiresOn,
      batchLabel: label,
      ...at(NOW.toISOString()),
    });
  const A = await add(3000, '2027-01-31', 'A');
  const X = await add(5000, '2026-12-10', 'X');
  const B = await add(4000, '2027-03-01', 'B');
  const U = await add(10_000, undefined, 'U');
  const prescribe = (petId: string) =>
    data.prescriptions.create({
      petId,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
    });
  /** Links a prescription to the item through the contract (IN-03-RX). */
  const link = (prescriptionId: string) =>
    data.prescriptions.update({ id: prescriptionId, version: 1, inventoryItemId: item.id });
  return { ...data, item, A, X, B, U, prescribe, link };
}

const balances = (detail: {
  batches: { batchLabel: string | null; remainingQuantity: number }[];
}) => Object.fromEntries(detail.batches.map((b) => [b.batchLabel, b.remainingQuantity]));

describe('inventory: use', () => {
  it('takes from the earliest expiry first, skipping expired and leaving unknown expiry last', async () => {
    const { inventory, db, item, ownerId, A, B, U } = await setupStock();
    const result = await inventory.use({ itemId: item.id, quantity: '8' });
    expect(balances(result)).toEqual({ X: 5, U: 9 });
    expect(result.batches.find((b) => b.batchLabel === 'X')!.status).toBe('EXPIRED');
    expect(result).toMatchObject({ physicalQuantity: 14, usableQuantity: 9 });
    expect(await inventory.get(item.id)).toEqual(result);

    const ledger = await db.read(async (c) => ({
      tx: await c.get<{ id: string }>(
        `SELECT id, owner_id, type, reason, pet_id, prescription_id, request_key
         FROM stock_transactions WHERE type = 'USE'`,
      ),
      entries: await c.all<{ batch_id: string; signed_quantity_milli: number }>(
        `SELECT batch_id, signed_quantity_milli FROM stock_entries WHERE transaction_type = 'USE'
         ORDER BY signed_quantity_milli`,
      ),
      log: await c.all(
        `SELECT entity_type, entity_id, entity_version, action, fields FROM change_log
         WHERE action = 'stock_transaction.use'`,
      ),
    }));
    const txId = ledger.tx!.id;
    expect(ledger.tx).toEqual({
      id: txId,
      owner_id: ownerId,
      type: 'USE',
      reason: null,
      pet_id: null,
      prescription_id: null,
      request_key: txId,
    });
    expect(ledger.entries).toEqual([
      { batch_id: B, signed_quantity_milli: -4000 },
      { batch_id: A, signed_quantity_milli: -3000 },
      { batch_id: U, signed_quantity_milli: -1000 },
    ]);
    expect(ledger.log).toEqual([
      {
        entity_type: 'stock_transaction',
        entity_id: txId,
        entity_version: 1,
        action: 'stock_transaction.use',
        fields: '["quantity"]',
      },
    ]);
  });

  it('takes from the earliest expiry first, whatever order the batches were added in', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({ name: 'Wet food', category: 'FOOD', unit: 'GRAM' });
    const add = (expiresOn: string, batchLabel: string, createdAt: string) =>
      addBatch(data.db, data.ownerId, item.id, {
        quantityMilli: 5000,
        expiresOn,
        batchLabel,
        createdAt,
      });
    await add('2027-06-30', 'June', '2026-12-01T00:00:00.000Z');
    await add('2027-01-31', 'January', '2026-12-05T00:00:00.000Z');
    const result = await data.inventory.use({ itemId: item.id, quantity: 2 });
    expect(balances(result)).toEqual({ January: 3, June: 5 });
  });

  it('takes only from the chosen batch', async () => {
    const { inventory, item, B } = await setupStock();
    const result = await inventory.use({ itemId: item.id, quantity: 2, batchId: B });
    expect(balances(result)).toEqual({ A: 3, B: 2, X: 5, U: 10 });
  });

  it("uses a batch dated the owner's today, judged in the owner's zone", async () => {
    const { inventory, db, deps, ownerId, item } = await setupStock();
    const today = await addBatch(db, ownerId, item.id, {
      quantityMilli: 1000,
      expiresOn: '2026-12-11',
      batchLabel: 'T',
    });
    // 17:00Z on 11 Dec is already 12 Dec in Manila: the batch has expired there.
    const late = createInventoryRepository(
      db,
      { ...deps, now: () => new Date('2026-12-11T17:00:00Z') },
      ownerId,
    );
    const error = await rejection(late.use({ itemId: item.id, quantity: 1, batchId: today }));
    expect(fieldsOf(error)).toEqual({ batchId: [EXPIRED_BATCH_MESSAGE] });

    const result = await inventory.use({ itemId: item.id, quantity: 1, batchId: today });
    expect(balances(result).T).toBeUndefined();
  });

  it("uses a batch dated the owner's today when the UTC date is already tomorrow", async () => {
    const { inventory, db, ownerId, item, X } = await setupStock();
    // 02:00Z on 11 Dec is still 10 Dec in Los Angeles: a batch dated 10 Dec is usable there.
    await db.write(['owners'], (c) =>
      c.run("UPDATE owners SET time_zone = 'America/Los_Angeles' WHERE id = ?", [ownerId]),
    );
    const chosen = await inventory.use({ itemId: item.id, quantity: 1, batchId: X });
    expect(balances(chosen).X).toBe(4);
    expect(chosen.batches.find((b) => b.batchLabel === 'X')!.status).toBe('USABLE');
    // The default order now starts with X (10 Dec), the earliest usable expiry.
    const result = await inventory.use({ itemId: item.id, quantity: 4 });
    expect(balances(result).X).toBeUndefined();
    expect(balances(result).A).toBe(3);
  });

  it('uses the whole usable balance, then refuses one more', async () => {
    const { inventory, db, item } = await setupStock();
    const result = await inventory.use({ itemId: item.id, quantity: '17' });
    expect(result.usableQuantity).toBe(0);
    expect(balances(result)).toEqual({ X: 5 });

    const before = await ledgerCounts(db);
    const error = await rejection(inventory.use({ itemId: item.id, quantity: '0.001' }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(NOT_ENOUGH_STOCK_MESSAGE);
    expect(error.details).toEqual({ current: await inventory.get(item.id) });
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('refuses more than the chosen batch holds, with the refreshed balance', async () => {
    const { inventory, db, item, A } = await setupStock();
    const before = await ledgerCounts(db);
    const error = await rejection(inventory.use({ itemId: item.id, quantity: 4, batchId: A }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(NOT_ENOUGH_STOCK_MESSAGE);
    expect((error.details as { current: unknown }).current).toEqual(await inventory.get(item.id));
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('lets only the allowable one of two concurrent uses through', async () => {
    const data = await setupInventory();
    const item = await data.inventory.create({
      name: 'Litter',
      category: 'SUPPLY',
      unit: 'GRAM',
      initialQuantity: 10,
    });
    const results = await Promise.allSettled([
      data.inventory.use({ itemId: item.id, quantity: 6 }),
      data.inventory.use({ itemId: item.id, quantity: 6 }),
    ]);
    const done = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(done).toHaveLength(1);
    expect(done[0]!.value.usableQuantity).toBe(4);
    expect(failed).toHaveLength(1);
    const error = failed[0]!.reason as {
      code: string;
      details: { current: { usableQuantity: number } };
    };
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.details.current.usableQuantity).toBe(4);
  });

  it('records the pet and prescription it was for', async () => {
    const { inventory, db, item, rex, prescribe, link } = await setupStock();
    const rx = await prescribe(rex.id);
    await link(rx.id);
    await inventory.use({ itemId: item.id, quantity: 1, petId: rex.id, prescriptionId: rx.id });
    const row = await db.read(async (c) => ({
      tx: await c.get(`SELECT pet_id, prescription_id FROM stock_transactions WHERE type = 'USE'`),
      log: await c.get<{ fields: string }>(
        `SELECT fields FROM change_log WHERE action = 'stock_transaction.use'`,
      ),
    }));
    expect(row.tx).toEqual({ pet_id: rex.id, prescription_id: rx.id });
    expect(row.log!.fields).toBe('["quantity","petId","prescriptionId"]');
  });

  it('allows a stopped prescription', async () => {
    const { inventory, db, item, rex, prescribe, link } = await setupStock();
    const rx = await prescribe(rex.id);
    await link(rx.id);
    await db.write(['prescriptions'], (c) =>
      c.run('UPDATE prescriptions SET stopped_at = ? WHERE record_id = ?', [
        NOW.toISOString(),
        rx.id,
      ]),
    );
    const result = await inventory.use({ itemId: item.id, quantity: 1, prescriptionId: rx.id });
    expect(result.usableQuantity).toBe(16);
  });

  it('reports every field error together', async () => {
    const { inventory, db, item, mochi, X, prescribe, link, rex } = await setupStock();
    const unlinked = await prescribe(rex.id);
    const before = await ledgerCounts(db);
    const error = await rejection(
      inventory.use({
        itemId: item.id,
        quantity: '0',
        batchId: X,
        petId: mochi.id,
        prescriptionId: unlinked.id,
      }),
    );
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(error)).toEqual({
      quantity: ['Enter a quantity greater than 0.'],
      batchId: [EXPIRED_BATCH_MESSAGE],
      petId: [PET_NOT_LINKED_MESSAGE],
      prescriptionId: [PRESCRIPTION_NOT_LINKED_MESSAGE],
    });
    expect(await ledgerCounts(db)).toEqual(before);

    const forMochi = await prescribe(mochi.id);
    await link(forMochi.id);
    const otherPet = await rejection(
      inventory.use({ itemId: item.id, quantity: 1, petId: rex.id, prescriptionId: forMochi.id }),
    );
    expect(fieldsOf(otherPet)).toEqual({ prescriptionId: [PRESCRIPTION_OTHER_PET_MESSAGE] });

    const pills = await inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 10,
    });
    const half = await rejection(inventory.use({ itemId: pills.id, quantity: '1.5' }));
    expect(fieldsOf(half)).toEqual({
      quantity: ['This unit counts whole items. Enter a whole number.'],
    });
  });

  it("answers not found for what it can't reach", async () => {
    const data = await setupStock();
    const { inventory, db, deps, item, rex, mochi, prescribe, link } = data;
    const other = await addOtherOwnerItem(db);
    const otherItem = await inventory.create({ name: 'Treats', category: 'FOOD', unit: 'GRAM' });
    const otherBatch = await addBatch(db, data.ownerId, otherItem.id, { quantityMilli: 1000 });
    const voided = await prescribe(rex.id);
    await link(voided.id);
    await voidRecord(db, voided.id);
    const theirs = await createPrescriptionRepository(db, deps, other.ownerId).create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: '1 tablet',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
    });
    const forArchived = await prescribe(mochi.id);
    await link(forArchived.id);
    await archivePet(db, mochi.id);
    await db.write(['inventory_pets'], (c) =>
      c.run(
        'INSERT INTO inventory_pets (owner_id, item_id, pet_id, created_at) VALUES (?, ?, ?, ?)',
        [data.ownerId, item.id, mochi.id, NOW.toISOString()],
      ),
    );
    const archived = await inventory.create({
      name: 'Old',
      category: 'FOOD',
      unit: 'GRAM',
      initialQuantity: 5,
    });
    await db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [
        NOW.toISOString(),
        archived.id,
      ]),
    );

    const before = await ledgerCounts(db);
    for (const input of [
      { itemId: '01900000-0000-7000-8000-00000000ffff', quantity: 1 },
      { itemId: 'not-an-id', quantity: 1 },
      { itemId: other.itemId, quantity: 1 },
      { itemId: archived.id, quantity: 1 },
      { itemId: item.id, quantity: 1, batchId: otherBatch },
      { itemId: item.id, quantity: 1, batchId: 'nope' },
      { itemId: item.id, quantity: 1, petId: other.petId },
      { itemId: item.id, quantity: 1, petId: mochi.id },
      { itemId: item.id, quantity: 1, prescriptionId: voided.id },
      { itemId: item.id, quantity: 1, prescriptionId: forArchived.id },
      { itemId: item.id, quantity: 1, prescriptionId: theirs.id },
      { itemId: item.id, quantity: 1, prescriptionId: 'nope' },
    ]) {
      const error = await rejection(inventory.use(input));
      expect(error.code, JSON.stringify(input)).toBe(ErrorCode.NOT_FOUND);
    }
    expect(await ledgerCounts(db)).toEqual(before);
  });

  it('checks the shape first', async () => {
    const { inventory, item } = await setupStock();
    expect(fieldsOf(await rejection(inventory.use({} as never)))).toEqual({
      itemId: [REQUIRED],
      quantity: [REQUIRED],
    });
    expect(
      fieldsOf(await rejection(inventory.use({ itemId: 1, quantity: [], extra: 1 } as never))),
    ).toEqual({ itemId: [INVALID], quantity: [INVALID], extra: [NOT_ALLOWED] });
    expect(
      fieldsOf(
        await rejection(
          inventory.use({ itemId: item.id, quantity: 1, batchId: 7, petId: null } as never),
        ),
      ),
    ).toEqual({ batchId: [INVALID], petId: [INVALID] });
  });

  it("doesn't change the item's version", async () => {
    const { inventory, item } = await setupStock();
    const result = await inventory.use({ itemId: item.id, quantity: 1 });
    expect(result.version).toBe(item.version);
    expect(result.updatedAt).toBe(item.updatedAt);
  });
});

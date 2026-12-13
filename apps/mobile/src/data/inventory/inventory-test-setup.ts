// Tests only: app code never imports this file.
import { expect } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';

export const NOW = new Date('2026-12-11T02:00:00Z');

export async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

export const fieldsOf = (e: DataError) =>
  (e.details as { fields: Record<string, string[]> }).fields;

export const archivePet = (db: Database, id: string) =>
  db.write(['pets'], (c) =>
    c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), id]),
  );

export async function setupInventory() {
  const data = await openReadyTestData({ now: NOW });
  const rex = await data.pets.create({ name: 'Rex', species: 'DOG' });
  const mochi = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  return { ...data, rex, mochi };
}

/** Another owner with one pet and one item of their own (opening batch and transaction too). */
export async function addOtherOwnerItem(db: Database) {
  const other = await addOtherOwnerPet(db);
  const itemId = '01900000-0000-7000-8000-0000000000c1';
  const batchId = '01900000-0000-7000-8000-0000000000c2';
  const txId = '01900000-0000-7000-8000-0000000000c3';
  const at = NOW.toISOString();
  await db.write(['inventory_items', 'stock_batches', 'stock_transactions'], async (c) => {
    await c.run(
      `INSERT INTO inventory_items (id, owner_id, name, category, unit, created_at, updated_at)
       VALUES (?, ?, 'Their food', 'FOOD', 'GRAM', ?, ?)`,
      [itemId, other.ownerId, at, at],
    );
    await c.run(
      `INSERT INTO inventory_pets (owner_id, item_id, pet_id, created_at) VALUES (?, ?, ?, ?)`,
      [other.ownerId, itemId, other.petId, at],
    );
    await c.run(
      `INSERT INTO stock_batches (id, owner_id, item_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [batchId, other.ownerId, itemId, at, at],
    );
    await c.run(
      `INSERT INTO stock_transactions (id, owner_id, item_id, type, request_key, recorded_at)
       VALUES (?, ?, ?, 'OPENING', ?, ?)`,
      [txId, other.ownerId, itemId, txId, at],
    );
    await c.run(
      `INSERT INTO stock_entries (id, owner_id, item_id, transaction_id, transaction_type, batch_id,
         signed_quantity_milli) VALUES (?, ?, ?, ?, 'OPENING', ?, 5000)`,
      ['01900000-0000-7000-8000-0000000000c4', other.ownerId, itemId, txId, batchId],
    );
  });
  return { ...other, itemId };
}

/**
 * Tests only: adds a batch with a RESTOCK transaction and its entry straight to the database, so
 * reads can be tested apart from `restock`. Returns the batch ID.
 */
export async function addBatch(
  db: Database,
  ownerId: string,
  itemId: string,
  options: {
    quantityMilli: number;
    batchLabel?: string;
    expiresOn?: string;
    createdAt?: string;
  },
): Promise<string> {
  const at = options.createdAt ?? NOW.toISOString();
  const batchId = crypto.randomUUID();
  const txId = crypto.randomUUID();
  await db.write(['stock_batches', 'stock_transactions', 'stock_entries'], async (c) => {
    await c.run(
      `INSERT INTO stock_batches (id, owner_id, item_id, batch_label, expires_on, created_at,
         updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [batchId, ownerId, itemId, options.batchLabel ?? null, options.expiresOn ?? null, at, at],
    );
    await c.run(
      `INSERT INTO stock_transactions (id, owner_id, item_id, type, request_key, recorded_at)
       VALUES (?, ?, ?, 'RESTOCK', ?, ?)`,
      [txId, ownerId, itemId, txId, at],
    );
    await c.run(
      `INSERT INTO stock_entries (id, owner_id, item_id, transaction_id, transaction_type, batch_id,
         signed_quantity_milli) VALUES (?, ?, ?, ?, 'RESTOCK', ?, ?)`,
      [crypto.randomUUID(), ownerId, itemId, txId, batchId, options.quantityMilli],
    );
  });
  return batchId;
}

/** Tests only: row counts of the ledger tables and the change log, to prove nothing was written. */
export const ledgerCounts = (db: Database) =>
  db.read(async (c) => {
    const out: Record<string, number> = {};
    for (const t of ['stock_batches', 'stock_transactions', 'stock_entries', 'change_log']) {
      out[t] = (await c.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`))!.n;
    }
    return out;
  });

/** Tests only: voids a care record straight in the database. */
export const voidRecord = (db: Database, recordId: string) =>
  db.write(['care_records'], (c) =>
    c.run(
      `UPDATE care_records SET status = 'VOIDED', voided_at = ?, void_reason = 'Entered twice'
       WHERE id = ?`,
      [NOW.toISOString(), recordId],
    ),
  );

export interface AlertRow {
  item_id: string;
  batch_id: string | null;
  type: string;
  episode_number: number;
  resolved_at: string | null;
}

/** Tests only: every stored stock alert (IN-04), oldest first. */
export const alertRows = (db: Database) =>
  db.read((c) =>
    c.all<AlertRow>(
      `SELECT item_id, batch_id, type, episode_number, resolved_at FROM inventory_alerts
       ORDER BY rowid`,
    ),
  );

export interface SupplyReminderRow {
  id: string;
  alert_id: string;
  item_id: string;
  alert_type: string;
  occurrence_key: string;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
}

/** Tests only: every reminder occurrence of a stock alert (RM-02-IN), oldest first. */
export const supplyReminders = (db: Database) =>
  db.read((c) =>
    c.all<SupplyReminderRow>(
      `SELECT o.id, a.id AS alert_id, a.item_id, a.type AS alert_type, o.occurrence_key,
              o.trigger_at_utc, o.state, o.available_at
         FROM reminder_occurrences o
         JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
         JOIN inventory_alerts a ON a.owner_id = s.owner_id AND a.id = s.inventory_alert_id
        ORDER BY o.rowid`,
    ),
  );

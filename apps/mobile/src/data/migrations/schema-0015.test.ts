import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const PET = '01900000-0000-7000-8000-000000000002';
const OTHER_OWNER = '01900000-0000-7000-8000-00000000000a';
const OTHER_PET = '01900000-0000-7000-8000-00000000000b';
const OLD_LOG = '01900000-0000-7000-8000-000000000050';
const NOW = '2026-12-11T02:00:00.000Z';

let conn: SqlConnection;
let next = 0x100;
const newId = () => `01900000-0000-7000-8000-${(next++).toString(16).padStart(12, '0')}`;

function insert(table: string, row: Record<string, SqlValue>) {
  const keys = Object.keys(row);
  return conn.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

async function addItem(cols: Record<string, SqlValue> = {}, ownerId = OWNER): Promise<string> {
  const id = newId();
  await insert('inventory_items', {
    id,
    owner_id: ownerId,
    name: 'Kibble',
    category: 'FOOD',
    unit: 'GRAM',
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });
  return id;
}

async function addBatch(itemId: string, ownerId = OWNER): Promise<string> {
  const id = newId();
  await insert('stock_batches', {
    id,
    owner_id: ownerId,
    item_id: itemId,
    created_at: NOW,
    updated_at: NOW,
  });
  return id;
}

async function addTransaction(
  itemId: string,
  type: string,
  cols: Record<string, SqlValue> = {},
  ownerId = OWNER,
): Promise<string> {
  const id = newId();
  await insert('stock_transactions', {
    id,
    owner_id: ownerId,
    item_id: itemId,
    type,
    request_key: id,
    recorded_at: NOW,
    ...cols,
  });
  return id;
}

async function addEntry(
  itemId: string,
  transactionId: string,
  type: string,
  batchId: string,
  milli: number,
  ownerId = OWNER,
): Promise<void> {
  await insert('stock_entries', {
    id: newId(),
    owner_id: ownerId,
    item_id: itemId,
    transaction_id: transactionId,
    transaction_type: type,
    batch_id: batchId,
    signed_quantity_milli: milli,
  });
}

const balance = async (batchId: string) =>
  (await conn.get<{ remaining_milli: number }>(
    'SELECT remaining_milli FROM stock_batches WHERE id = ?',
    [batchId],
  ))!.remaining_milli;

async function addOtherOwner(): Promise<void> {
  await conn.exec('DROP INDEX owners_single');
  await insert('owners', { id: OTHER_OWNER, created_at: NOW, updated_at: NOW });
  await insert('pets', {
    id: OTHER_PET,
    owner_id: OTHER_OWNER,
    name: 'Max',
    species: 'CAT',
    created_at: NOW,
    updated_at: NOW,
  });
}

// A phone on version 14 with one change-log row, then migrated to the latest.
beforeEach(async () => {
  conn = openNodeConnection();
  for (const m of MIGRATIONS.filter((m) => m.version <= 14)) {
    await conn.exec(m.sql);
    await conn.exec(`PRAGMA user_version = ${m.version}`);
  }
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
  await insert('pets', {
    id: PET,
    owner_id: OWNER,
    name: 'Rex',
    species: 'DOG',
    created_at: NOW,
    updated_at: NOW,
  });
  await insert('change_log', {
    id: OLD_LOG,
    owner_id: OWNER,
    entity_type: 'pet',
    entity_id: PET,
    entity_version: 1,
    action: 'pet.created',
    fields: '["name"]',
    occurred_at: NOW,
  });
  await migrate(createDatabase(conn));
});

describe('inventory_items (0015)', () => {
  it('takes every category and unit, with the IN-04 defaults', async () => {
    for (const category of ['FOOD', 'MEDICATION', 'SUPPLEMENT', 'SUPPLY']) {
      await addItem({ category });
    }
    for (const unit of ['PIECE', 'TABLET', 'CAPSULE', 'SACHET', 'GRAM', 'MILLILITER']) {
      await addItem({ unit });
    }
    const id = await addItem();
    expect(
      await conn.get(
        `SELECT low_stock_threshold_milli, expiry_lead_days, archived_at, version
         FROM inventory_items WHERE id = ?`,
        [id],
      ),
    ).toEqual({
      low_stock_threshold_milli: null,
      expiry_lead_days: 7,
      archived_at: null,
      version: 1,
    });
  });

  it('refuses other categories, units and bad names', async () => {
    await expect(addItem({ category: 'GROOMING' })).rejects.toThrow(/CHECK/);
    await expect(addItem({ unit: 'KILOGRAM' })).rejects.toThrow(/CHECK/);
    await expect(addItem({ name: '   ' })).rejects.toThrow(/CHECK/);
    await expect(addItem({ name: 'a'.repeat(151) })).rejects.toThrow(/CHECK/);
    await addItem({ name: 'a'.repeat(150) });
  });

  it('checks the threshold, the expiry lead and the version', async () => {
    await addItem({ low_stock_threshold_milli: 0 });
    await addItem({ unit: 'TABLET', low_stock_threshold_milli: 2000 });
    await expect(addItem({ low_stock_threshold_milli: -1 })).rejects.toThrow(/CHECK/);
    await expect(addItem({ unit: 'TABLET', low_stock_threshold_milli: 2500 })).rejects.toThrow(
      /CHECK/,
    );
    await addItem({ expiry_lead_days: 30 });
    await expect(addItem({ expiry_lead_days: 14 })).rejects.toThrow(/CHECK/);
    await expect(addItem({ version: 0 })).rejects.toThrow(/CHECK/);
  });

  it('allows duplicate names', async () => {
    await addItem({ name: 'Kibble' });
    await addItem({ name: 'Kibble' });
  });

  it('never changes its unit', async () => {
    const id = await addItem();
    await conn.run("UPDATE inventory_items SET name = 'Wet food', version = 2 WHERE id = ?", [id]);
    await expect(
      conn.run("UPDATE inventory_items SET unit = 'MILLILITER' WHERE id = ?", [id]),
    ).rejects.toThrow(/unit is fixed/);
    await conn.run("UPDATE inventory_items SET unit = 'GRAM' WHERE id = ?", [id]);
  });
});

describe('inventory_pets (0015)', () => {
  it('links an item to several pets, once each', async () => {
    const item = await addItem();
    const second = newId();
    await insert('pets', {
      id: second,
      owner_id: OWNER,
      name: 'Mochi',
      species: 'CAT',
      created_at: NOW,
      updated_at: NOW,
    });
    await insert('inventory_pets', {
      owner_id: OWNER,
      item_id: item,
      pet_id: PET,
      created_at: NOW,
    });
    await insert('inventory_pets', {
      owner_id: OWNER,
      item_id: item,
      pet_id: second,
      created_at: NOW,
    });
    await expect(
      insert('inventory_pets', { owner_id: OWNER, item_id: item, pet_id: PET, created_at: NOW }),
    ).rejects.toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it("refuses another owner's pet or item", async () => {
    await addOtherOwner();
    const mine = await addItem();
    const theirs = await addItem({}, OTHER_OWNER);
    await expect(
      insert('inventory_pets', {
        owner_id: OWNER,
        item_id: mine,
        pet_id: OTHER_PET,
        created_at: NOW,
      }),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      insert('inventory_pets', { owner_id: OWNER, item_id: theirs, pet_id: PET, created_at: NOW }),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it('indexes the items of a pet', async () => {
    const columns = await conn.all<{ name: string }>(
      "SELECT name FROM pragma_index_info('inventory_pets_owner_pet') ORDER BY seqno",
    );
    expect(columns.map((c) => c.name)).toEqual(['owner_id', 'pet_id']);
  });
});

describe('stock ledger (0015)', () => {
  it('starts a batch at zero and keeps its balance equal to the ledger sum', async () => {
    const item = await addItem();
    await expect(
      insert('stock_batches', {
        id: newId(),
        owner_id: OWNER,
        item_id: item,
        remaining_milli: 500,
        created_at: NOW,
        updated_at: NOW,
      }),
    ).rejects.toThrow(/starts at 0/);
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await addEntry(item, opening, 'OPENING', batch, 700);
    await expect(
      conn.run('UPDATE stock_batches SET remaining_milli = 900 WHERE id = ?', [batch]),
    ).rejects.toThrow(/must match its ledger/);
    await conn.run('UPDATE stock_batches SET remaining_milli = 700 WHERE id = ?', [batch]);
    expect(await balance(batch)).toBe(700);
  });

  it('takes whole thousandths only, never REAL or TEXT', async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await expect(addEntry(item, opening, 'OPENING', batch, 0.5)).rejects.toThrow(/CHECK/);
    await expect(
      addEntry(item, opening, 'OPENING', batch, 'abc' as unknown as number),
    ).rejects.toThrow(/CHECK/);
    await expect(addItem({ low_stock_threshold_milli: 1.5 })).rejects.toThrow(/CHECK/);
    expect(await balance(batch)).toBe(0);
  });

  it('keeps each batch balance equal to its entries', async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    expect(await balance(batch)).toBe(0);
    const opening = await addTransaction(item, 'OPENING');
    await addEntry(item, opening, 'OPENING', batch, 1250);
    expect(await balance(batch)).toBe(1250);
    const use = await addTransaction(item, 'USE');
    await addEntry(item, use, 'USE', batch, -250);
    expect(await balance(batch)).toBe(1000);
  });

  it('never lets a batch go below zero', async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await addEntry(item, opening, 'OPENING', batch, 500);
    const use = await addTransaction(item, 'USE');
    await expect(addEntry(item, use, 'USE', batch, -501)).rejects.toThrow(/CHECK/);
    expect(await balance(batch)).toBe(500);
  });

  it('allows a zero opening only', async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await addEntry(item, opening, 'OPENING', batch, 0);
    const restock = await addTransaction(item, 'RESTOCK');
    await expect(addEntry(item, restock, 'RESTOCK', batch, 0)).rejects.toThrow(/CHECK/);
  });

  it('checks the sign of each entry against its type', async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await addEntry(item, opening, 'OPENING', batch, 5000);
    const cases: [string, number, boolean][] = [
      ['OPENING', -1, false],
      ['RESTOCK', 1, true],
      ['RESTOCK', -1, false],
      ['USE', -1, true],
      ['USE', 1, false],
      ['DISPOSE', -1, true],
      ['DISPOSE', 1, false],
      ['ADJUST', 1, true],
      ['ADJUST', -1, true],
      ['ADJUST', 0, false],
    ];
    for (const [type, milli, ok] of cases) {
      const reason = type === 'DISPOSE' || type === 'ADJUST' ? 'Count' : null;
      const tx = await addTransaction(item, type, { reason });
      const entry = addEntry(item, tx, type, batch, milli);
      if (ok) await entry;
      else await expect(entry).rejects.toThrow(/CHECK/);
    }
  });

  it("refuses an entry whose type differs from its transaction's", async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await expect(addEntry(item, opening, 'RESTOCK', batch, 100)).rejects.toThrow(/FOREIGN KEY/);
  });

  it('needs whole quantities for discrete units', async () => {
    const item = await addItem({ unit: 'TABLET' });
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await expect(addEntry(item, opening, 'OPENING', batch, 2500)).rejects.toThrow(/whole/);
    await addEntry(item, opening, 'OPENING', batch, 2000);
  });

  it('is append-only', async () => {
    const item = await addItem();
    const batch = await addBatch(item);
    const opening = await addTransaction(item, 'OPENING');
    await addEntry(item, opening, 'OPENING', batch, 100);
    await expect(conn.run("UPDATE stock_transactions SET reason = 'x'")).rejects.toThrow(
      /immutable/,
    );
    await expect(conn.run('DELETE FROM stock_transactions')).rejects.toThrow(/immutable/);
    await expect(conn.run('UPDATE stock_entries SET signed_quantity_milli = 5')).rejects.toThrow(
      /immutable/,
    );
    await expect(conn.run('DELETE FROM stock_entries')).rejects.toThrow(/immutable/);
  });

  it('needs a reason for disposals and adjustments, and a reversal target only on REVERSE', async () => {
    const item = await addItem();
    await expect(addTransaction(item, 'DISPOSE')).rejects.toThrow(/CHECK/);
    await expect(addTransaction(item, 'ADJUST', { reason: '  ' })).rejects.toThrow(/CHECK/);
    await expect(addTransaction(item, 'ADJUST', { reason: 'a'.repeat(501) })).rejects.toThrow(
      /CHECK/,
    );
    const opening = await addTransaction(item, 'OPENING');
    await expect(addTransaction(item, 'REVERSE')).rejects.toThrow(/CHECK/);
    await expect(addTransaction(item, 'USE', { reverses_transaction_id: opening })).rejects.toThrow(
      /CHECK/,
    );
    await addTransaction(item, 'REVERSE', { reverses_transaction_id: opening });
    await expect(
      addTransaction(item, 'REVERSE', { reverses_transaction_id: opening }),
    ).rejects.toThrow(/UNIQUE/);
  });

  it('keeps request keys unique per owner', async () => {
    const item = await addItem();
    await addTransaction(item, 'OPENING', { request_key: 'k1' });
    await expect(addTransaction(item, 'OPENING', { request_key: 'k1' })).rejects.toThrow(/UNIQUE/);
    await expect(addTransaction(item, 'OPENING', { request_key: '' })).rejects.toThrow(/CHECK/);
  });

  it("refuses another owner's item, batch or pet in the ledger", async () => {
    await addOtherOwner();
    const mine = await addItem();
    const theirs = await addItem({}, OTHER_OWNER);
    const theirBatch = await addBatch(theirs, OTHER_OWNER);
    await expect(addBatch(theirs)).rejects.toThrow(/FOREIGN KEY/);
    await expect(addTransaction(theirs, 'OPENING')).rejects.toThrow(/FOREIGN KEY/);
    await expect(addTransaction(mine, 'USE', { pet_id: OTHER_PET })).rejects.toThrow(/FOREIGN KEY/);
    const opening = await addTransaction(mine, 'OPENING');
    await expect(addEntry(mine, opening, 'OPENING', theirBatch, 100)).rejects.toThrow(
      /FOREIGN KEY/,
    );
  });

  it("refuses a batch of another item in an item's transaction", async () => {
    const first = await addItem();
    const second = await addItem();
    const batch = await addBatch(second);
    const opening = await addTransaction(first, 'OPENING');
    await expect(addEntry(first, opening, 'OPENING', batch, 100)).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe('timestamps (0015)', () => {
  it('stores instants as ISO-8601 UTC with milliseconds', async () => {
    await expect(addItem({ archived_at: 'yesterday' })).rejects.toThrow(/CHECK/);
    await addItem({ archived_at: NOW });
    const item = await addItem();
    await expect(
      insert('inventory_pets', { owner_id: OWNER, item_id: item, pet_id: PET, created_at: 'now' }),
    ).rejects.toThrow(/CHECK/);
    await expect(
      insert('stock_batches', {
        id: newId(),
        owner_id: OWNER,
        item_id: item,
        created_at: 'soon',
        updated_at: NOW,
      }),
    ).rejects.toThrow(/CHECK/);
    await expect(addTransaction(item, 'OPENING', { recorded_at: '2026-12-11' })).rejects.toThrow(
      /CHECK/,
    );
  });
});

describe('prescriptions.inventory_item_id (0015)', () => {
  async function addPrescription(itemId: string | null): Promise<string> {
    const id = newId();
    await insert('care_records', {
      id,
      owner_id: OWNER,
      pet_id: PET,
      kind: 'PRESCRIPTION',
      occurrence_date: '2026-12-08',
      created_at: NOW,
      updated_at: NOW,
    });
    await insert('prescriptions', {
      record_id: id,
      owner_id: OWNER,
      pet_id: PET,
      medication_name: 'Amoxicillin',
      dose_instructions: 'As directed',
      starts_on: '2026-12-08',
      schedule_mode: 'MANUAL',
      time_zone: 'UTC',
      inventory_item_id: itemId,
    });
    return id;
  }

  it("links only the owner's own item", async () => {
    await addOtherOwner();
    const mine = await addItem();
    const theirs = await addItem({}, OTHER_OWNER);
    await addPrescription(null);
    const rx = await addPrescription(mine);
    await expect(addPrescription(theirs)).rejects.toThrow(/inventory item/);
    await expect(addPrescription(newId())).rejects.toThrow(/inventory item/);
    await expect(
      conn.run('UPDATE prescriptions SET inventory_item_id = ? WHERE record_id = ?', [theirs, rx]),
    ).rejects.toThrow(/inventory item/);
    await conn.run('UPDATE prescriptions SET inventory_item_id = NULL WHERE record_id = ?', [rx]);
  });
});

describe('change_log (0015)', () => {
  const log = (entityType: string) =>
    insert('change_log', {
      id: newId(),
      owner_id: OWNER,
      entity_type: entityType,
      entity_id: newId(),
      entity_version: 1,
      action: `${entityType}.created`,
      fields: '[]',
      occurred_at: NOW,
    });

  it('keeps earlier rows and takes inventory items and stock transactions', async () => {
    expect(await conn.get('SELECT action FROM change_log WHERE id = ?', [OLD_LOG])).toEqual({
      action: 'pet.created',
    });
    await log('attachment');
    await log('inventory_item');
    await log('stock_transaction');
    await expect(log('stock')).rejects.toThrow(/CHECK/);
  });

  it('stays append-only', async () => {
    await expect(conn.run("UPDATE change_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(conn.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });
});

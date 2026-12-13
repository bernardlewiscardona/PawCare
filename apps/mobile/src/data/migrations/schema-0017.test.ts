import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { LATEST_VERSION, MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-00000000000a';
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

async function addItem(ownerId = OWNER): Promise<string> {
  const id = newId();
  await insert('inventory_items', {
    id,
    owner_id: ownerId,
    name: 'Kibble',
    category: 'FOOD',
    unit: 'GRAM',
    created_at: NOW,
    updated_at: NOW,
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

function addAlert(cols: Record<string, SqlValue>): Promise<unknown> {
  return insert('inventory_alerts', {
    id: newId(),
    owner_id: OWNER,
    batch_id: null,
    type: 'LOW_STOCK',
    episode_number: 1,
    opened_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });
}

async function setUpOwners(c: SqlConnection) {
  conn = c;
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
  // The phone holds one owner; tests drop that rule to prove the same-owner keys.
  await conn.exec('DROP INDEX owners_single');
  await insert('owners', { id: OTHER_OWNER, created_at: NOW, updated_at: NOW });
}

describe('inventory alerts (0017)', () => {
  it('migrates an existing database from 16 to 17', async () => {
    const old = openNodeConnection();
    for (const m of MIGRATIONS.filter((m) => m.version <= 16)) await old.exec(m.sql);
    await old.exec('PRAGMA user_version = 16');

    expect(await migrate(createDatabase(old))).toEqual({ from: 16, to: LATEST_VERSION });
    const table = await old.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inventory_alerts'",
    );
    expect(table?.name).toBe('inventory_alerts');
  });

  describe('rules', () => {
    beforeEach(async () => {
      const c = openNodeConnection();
      await migrate(createDatabase(c));
      await setUpOwners(c);
    });

    it('refuses a low-stock alert with a batch, and a batch alert without one', async () => {
      const item = await addItem();
      const batch = await addBatch(item);
      await expect(addAlert({ item_id: item, batch_id: batch })).rejects.toThrow(/CHECK/);
      await expect(addAlert({ item_id: item, type: 'EXPIRING' })).rejects.toThrow(/CHECK/);
      await addAlert({ item_id: item, batch_id: batch, type: 'EXPIRED' });
      await addAlert({ item_id: item });
    });

    it('allows one open low-stock episode per supply', async () => {
      const item = await addItem();
      await addAlert({ item_id: item });
      await expect(addAlert({ item_id: item, episode_number: 2 })).rejects.toThrow(/UNIQUE/);
      await conn.run('UPDATE inventory_alerts SET resolved_at = ? WHERE item_id = ?', [NOW, item]);
      await addAlert({ item_id: item, episode_number: 2 });
      await conn.run('UPDATE inventory_alerts SET resolved_at = ? WHERE item_id = ?', [NOW, item]);
      await expect(addAlert({ item_id: item, episode_number: 2 })).rejects.toThrow(/UNIQUE/);
      // Another supply has its own episodes.
      await addAlert({ item_id: await addItem() });
    });

    it('allows one alert of each type per batch', async () => {
      const item = await addItem();
      const batch = await addBatch(item);
      await addAlert({ item_id: item, batch_id: batch, type: 'EXPIRING' });
      await addAlert({ item_id: item, batch_id: batch, type: 'EXPIRED' });
      await expect(
        addAlert({ item_id: item, batch_id: batch, type: 'EXPIRING', resolved_at: NOW }),
      ).rejects.toThrow(/UNIQUE/);
    });

    it("refuses an alert on another owner's supply or batch", async () => {
      const theirs = await addItem(OTHER_OWNER);
      const theirBatch = await addBatch(theirs, OTHER_OWNER);
      const mine = await addItem();
      await expect(addAlert({ item_id: theirs })).rejects.toThrow(/FOREIGN KEY/);
      await expect(
        addAlert({ item_id: theirs, batch_id: theirBatch, type: 'EXPIRED' }),
      ).rejects.toThrow(/FOREIGN KEY/);
      // A batch of another of my supplies doesn't fit either.
      const otherMine = await addItem();
      const otherBatch = await addBatch(otherMine);
      await expect(
        addAlert({ item_id: mine, batch_id: otherBatch, type: 'EXPIRED' }),
      ).rejects.toThrow(/FOREIGN KEY/);
    });

    it('refuses an episode number below 1, an unknown type and a malformed time', async () => {
      const item = await addItem();
      await expect(addAlert({ item_id: item, episode_number: 0 })).rejects.toThrow(/CHECK/);
      await expect(addAlert({ item_id: item, type: 'RUNNING_OUT' })).rejects.toThrow(/CHECK/);
      await expect(addAlert({ item_id: item, opened_at: '2026-12-11 02:00' })).rejects.toThrow(
        /CHECK/,
      );
      await expect(addAlert({ item_id: item, resolved_at: '2026-12-11' })).rejects.toThrow(/CHECK/);
      await expect(addAlert({ item_id: item, id: 'short' })).rejects.toThrow(/CHECK/);
    });
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { LATEST_VERSION, MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-00000000000a';
const NOW = '2026-12-14T02:00:00.000Z';
const SAME_OWNER = /inventory alert must belong to the same owner/;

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

/** A supply with one open low-stock alert; returns the alert's ID. */
async function addAlert(ownerId = OWNER): Promise<string> {
  const itemId = newId();
  await insert('inventory_items', {
    id: itemId,
    owner_id: ownerId,
    name: 'Kibble',
    category: 'FOOD',
    unit: 'GRAM',
    created_at: NOW,
    updated_at: NOW,
  });
  const id = newId();
  await insert('inventory_alerts', {
    id,
    owner_id: ownerId,
    item_id: itemId,
    batch_id: null,
    type: 'LOW_STOCK',
    episode_number: 1,
    opened_at: NOW,
    created_at: NOW,
    updated_at: NOW,
  });
  return id;
}

async function addSchedule(alertId: string, ownerId = OWNER): Promise<string> {
  const id = newId();
  await insert('reminder_schedules', {
    id,
    owner_id: ownerId,
    inventory_alert_id: alertId,
    created_at: NOW,
    updated_at: NOW,
  });
  return id;
}

describe('reminder schedules of stock alerts (0018)', () => {
  it('is version 18 and migrates an existing database from 17', async () => {
    expect(LATEST_VERSION).toBe(18);
    const old = openNodeConnection();
    for (const m of MIGRATIONS.filter((m) => m.version <= 17)) await old.exec(m.sql);
    await old.exec('PRAGMA user_version = 17');
    expect(await migrate(createDatabase(old))).toEqual({ from: 17, to: 18 });
  });

  describe('rules', () => {
    beforeEach(async () => {
      const c = openNodeConnection();
      await migrate(createDatabase(c));
      conn = c;
      await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
      // The phone holds one owner; tests drop that rule to prove the same-owner check.
      await conn.exec('DROP INDEX owners_single');
      await insert('owners', { id: OTHER_OWNER, created_at: NOW, updated_at: NOW });
    });

    it("accepts the owner's own alert", async () => {
      await expect(addSchedule(await addAlert())).resolves.toBeTypeOf('string');
    });

    it('refuses a missing alert', async () => {
      await expect(addSchedule(newId())).rejects.toThrow(SAME_OWNER);
    });

    it("refuses another owner's alert", async () => {
      await expect(addSchedule(await addAlert(OTHER_OWNER), OWNER)).rejects.toThrow(SAME_OWNER);
    });

    it("refuses moving a schedule to another owner's alert", async () => {
      const id = await addSchedule(await addAlert());
      const theirs = await addAlert(OTHER_OWNER);
      await expect(
        conn.run('UPDATE reminder_schedules SET inventory_alert_id = ? WHERE id = ?', [theirs, id]),
      ).rejects.toThrow(SAME_OWNER);
    });
  });
});

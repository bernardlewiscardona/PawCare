import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { openTestData } from '../testing/test-data';
import { MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const LOG1 = '01900000-0000-7000-8000-000000000011';
const LOG2 = '01900000-0000-7000-8000-000000000012';
const LOG3 = '01900000-0000-7000-8000-000000000013';
const NOW = '2026-12-03T00:00:00.000Z';

let conn: SqlConnection;
let db: Database;

function insert(table: string, row: Record<string, SqlValue>) {
  const keys = Object.keys(row);
  return conn.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

const log = (id: string, entity_type: string) =>
  insert('change_log', {
    id,
    owner_id: OWNER,
    entity_type,
    entity_id: OWNER,
    entity_version: 1,
    action: 'test',
    fields: '[]',
    occurred_at: NOW,
  });

// A phone on version 4 with an owner and two change-log rows, then migrated to the latest.
beforeEach(async () => {
  conn = openNodeConnection();
  db = createDatabase(conn);
  for (const m of MIGRATIONS.filter((m) => m.version <= 4)) {
    await conn.exec(m.sql);
    await conn.exec(`PRAGMA user_version = ${m.version}`);
  }
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
  await log(LOG1, 'owner');
  await log(LOG2, 'pet');
  await migrate(db);
});

const prefs = (cols: Record<string, SqlValue> = {}) =>
  conn.run(
    `UPDATE reminder_preferences SET ${Object.keys(cols)
      .map((k) => `${k} = ?`)
      .join(', ')}`,
    Object.values(cols),
  );

describe('reminder_preferences', () => {
  it('gives an existing owner the default preferences', async () => {
    const rows = await conn.all(
      `SELECT owner_id, push_enabled, appointment_lead_minutes, vaccine_lead_days,
              date_only_delivery_time, version FROM reminder_preferences`,
    );
    expect(rows).toEqual([
      {
        owner_id: OWNER,
        push_enabled: 0,
        appointment_lead_minutes: 1440,
        vaccine_lead_days: 7,
        date_only_delivery_time: '09:00:00',
        version: 1,
      },
    ]);
    const row = await conn.get<{ created_at: string }>(
      'SELECT created_at FROM reminder_preferences',
    );
    expect(row!.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('accepts the allowed values', async () => {
    await prefs({
      push_enabled: 1,
      appointment_lead_minutes: 60,
      vaccine_lead_days: 1,
      date_only_delivery_time: '23:59:00',
    });
  });

  it('rejects values outside the allowed choices', async () => {
    const bad: Record<string, SqlValue>[] = [
      { appointment_lead_minutes: 120 },
      { vaccine_lead_days: 3 },
      { push_enabled: 2 },
      { date_only_delivery_time: '24:00:00' },
      { date_only_delivery_time: '09:00' },
      { date_only_delivery_time: '09:00:30' },
      { date_only_delivery_time: '9:00:00' },
      { version: 0 },
    ];
    for (const cols of bad) await expect(prefs(cols)).rejects.toThrow(/CHECK/);
  });

  it('keeps one row per owner', async () => {
    await expect(
      insert('reminder_preferences', { owner_id: OWNER, created_at: NOW, updated_at: NOW }),
    ).rejects.toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it('gives a new owner a preferences row', async () => {
    const data = await openTestData();
    const row = await data.db.read((c) =>
      c.get<{ owner_id: string; version: number }>(
        'SELECT owner_id, version FROM reminder_preferences',
      ),
    );
    expect(row).toEqual({ owner_id: data.ownerId, version: 1 });
  });
});

describe('zone_prompt', () => {
  it('stores a declined zone and rejects an empty one', async () => {
    await insert('zone_prompt', { owner_id: OWNER, declined_zone: 'Europe/Malta' });
    await conn.run('DELETE FROM zone_prompt');
    await expect(insert('zone_prompt', { owner_id: OWNER, declined_zone: '' })).rejects.toThrow(
      /CHECK/,
    );
  });
});

describe('change_log after 0005', () => {
  it('keeps every earlier row', async () => {
    const ids = await conn.all<{ id: string }>('SELECT id FROM change_log ORDER BY id');
    expect(ids.map((r) => r.id)).toEqual([LOG1, LOG2]);
  });

  it('accepts reminder_preferences and still rejects unknown types', async () => {
    await log(LOG3, 'reminder_preferences');
    await expect(log('01900000-0000-7000-8000-000000000014', 'reminder')).rejects.toThrow(/CHECK/);
  });

  it('stays append-only', async () => {
    await expect(conn.run('UPDATE change_log SET action = ?', ['x'])).rejects.toThrow(
      /append-only/,
    );
    await expect(conn.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });
});

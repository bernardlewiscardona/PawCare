import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-000000000009';
const PET = '01900000-0000-7000-8000-000000000002';
const REMINDER = '01900000-0000-7000-8000-000000000030';
const NOW = '2026-12-08T00:00:00.000Z';

let conn: SqlConnection;

function insert(table: string, row: Record<string, SqlValue>, c: SqlConnection = conn) {
  const keys = Object.keys(row);
  return c.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

async function seed(c: SqlConnection) {
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW }, c);
  await insert(
    'pets',
    { id: PET, owner_id: OWNER, name: 'Rex', species: 'DOG', created_at: NOW, updated_at: NOW },
    c,
  );
}

beforeEach(async () => {
  conn = openNodeConnection();
  await migrate(createDatabase(conn));
  await seed(conn);
});

const add = (cols: Record<string, SqlValue> = {}) =>
  insert('custom_reminders', {
    id: REMINDER,
    owner_id: OWNER,
    pet_id: PET,
    title: 'Brush teeth',
    starts_at_local: '2026-12-09T07:00:00',
    time_zone: 'Asia/Manila',
    recurrence: 'NONE',
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });

describe('custom_reminders (0010)', () => {
  it('accepts a valid one-off with its defaults', async () => {
    await add();
    expect(
      await conn.get(
        'SELECT recurrence, ends_on, enabled, repeated_time, version FROM custom_reminders',
      ),
    ).toEqual({ recurrence: 'NONE', ends_on: null, enabled: 1, repeated_time: null, version: 1 });
  });

  it('accepts a daily reminder ending on its start day and a repeated time', async () => {
    await add({ recurrence: 'DAILY', ends_on: '2026-12-09' });
    await conn.run('DELETE FROM custom_reminders');
    await add({ repeated_time: 'LATER' });
    await conn.run('DELETE FROM custom_reminders');
    await add({ repeated_time: 'EARLIER' });
  });

  it('checks starts_at_local is a local minute', async () => {
    for (const bad of [
      '2026-12-09 07:00:00',
      '2026-13-01T07:00:00',
      '2026-12-09T07:00:15',
      '2026-12-09T07:00',
    ]) {
      await expect(add({ starts_at_local: bad })).rejects.toThrow(/CHECK/);
    }
  });

  it('checks the title and the zone', async () => {
    await expect(add({ title: '' })).rejects.toThrow(/CHECK/);
    await expect(add({ title: '   ' })).rejects.toThrow(/CHECK/);
    await expect(add({ title: 'x'.repeat(151) })).rejects.toThrow(/CHECK/);
    await expect(add({ time_zone: '' })).rejects.toThrow(/CHECK/);
    await add({ title: 'x'.repeat(150) });
  });

  it('checks recurrence, end date, enabled, version and repeated time', async () => {
    await expect(add({ recurrence: 'WEEKLY' })).rejects.toThrow(/CHECK/);
    await expect(add({ recurrence: 'DAILY', ends_on: '2026-12-08' })).rejects.toThrow(/CHECK/);
    await expect(add({ recurrence: 'NONE', ends_on: '2026-12-09' })).rejects.toThrow(/CHECK/);
    await expect(add({ recurrence: 'DAILY', ends_on: '2027-02-30' })).rejects.toThrow(/CHECK/);
    await expect(add({ recurrence: 'DAILY', ends_on: '2027-13-01' })).rejects.toThrow(/CHECK/);
    await expect(add({ enabled: 2 })).rejects.toThrow(/CHECK/);
    await expect(add({ version: 0 })).rejects.toThrow(/CHECK/);
    await expect(add({ repeated_time: 'BOTH' })).rejects.toThrow(/CHECK/);
  });

  it("rejects another owner's pet", async () => {
    await expect(add({ owner_id: OTHER_OWNER })).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe('change_log after 0010', () => {
  const entry = (id: string, type: string, c: SqlConnection = conn) =>
    c.run(
      `INSERT INTO change_log (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
       VALUES (?, ?, ?, ?, 1, 'created', '["title"]', ?)`,
      [id, OWNER, type, REMINDER, NOW],
    );

  it('accepts custom_reminder and stays append-only', async () => {
    await entry('01900000-0000-7000-8000-0000000000a1', 'custom_reminder');
    await expect(entry('01900000-0000-7000-8000-0000000000a2', 'other')).rejects.toThrow(/CHECK/);
    await expect(conn.run("UPDATE change_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(conn.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });

  it('keeps every row written before 0010', async () => {
    const old = openNodeConnection();
    for (const m of MIGRATIONS.filter((m) => m.version <= 9)) await old.exec(m.sql);
    await old.exec('PRAGMA user_version = 9');
    await seed(old);
    await entry('01900000-0000-7000-8000-0000000000b1', 'pet', old);
    await entry('01900000-0000-7000-8000-0000000000b2', 'dose_log', old);
    const before = await old.all('SELECT * FROM change_log ORDER BY id');

    expect((await migrate(createDatabase(old))).from).toBe(9);
    expect(await old.all('SELECT * FROM change_log ORDER BY id')).toEqual(before);
    await expect(old.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });
});

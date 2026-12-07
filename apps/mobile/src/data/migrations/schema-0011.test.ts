import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const ENTITY = '01900000-0000-7000-8000-000000000030';
const NOW = '2026-12-08T00:00:00.000Z';

const entry = (c: SqlConnection, id: string, type: string) =>
  c.run(
    `INSERT INTO change_log (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
     VALUES (?, ?, ?, ?, 1, 'read', '["readAt"]', ?)`,
    [id, OWNER, type, ENTITY, NOW],
  );

async function seedOwner(c: SqlConnection) {
  await c.run('INSERT INTO owners (id, created_at, updated_at) VALUES (?, ?, ?)', [
    OWNER,
    NOW,
    NOW,
  ]);
}

let conn: SqlConnection;

beforeEach(async () => {
  conn = openNodeConnection();
  await migrate(createDatabase(conn));
  await seedOwner(conn);
});

describe('reminder inbox (0011)', () => {
  it('accepts reminder_occurrence in the change log and keeps older rows', async () => {
    const old = openNodeConnection();
    for (const m of MIGRATIONS.filter((m) => m.version <= 10)) await old.exec(m.sql);
    await old.exec('PRAGMA user_version = 10');
    await seedOwner(old);
    await entry(old, '01900000-0000-7000-8000-0000000000b1', 'pet');
    const before = await old.all('SELECT * FROM change_log ORDER BY id');

    expect((await migrate(createDatabase(old))).from).toBe(10);
    expect(await old.all('SELECT * FROM change_log ORDER BY id')).toEqual(before);
    await entry(old, '01900000-0000-7000-8000-0000000000b2', 'reminder_occurrence');
    await expect(entry(old, '01900000-0000-7000-8000-0000000000b3', 'bogus')).rejects.toThrow(
      /CHECK/,
    );
  });

  it('keeps the change log append-only', async () => {
    await entry(conn, '01900000-0000-7000-8000-0000000000a1', 'reminder_occurrence');
    await expect(conn.run("UPDATE change_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(conn.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });

  it('adds the inbox index', async () => {
    const indexes = await conn.all<{ name: string }>('PRAGMA index_list(reminder_occurrences)');
    expect(indexes.map((i) => i.name)).toContain('reminder_occurrences_inbox');
    const cols = await conn.all<{ name: string }>('PRAGMA index_info(reminder_occurrences_inbox)');
    expect(cols.map((c) => c.name)).toEqual(['owner_id', 'state', 'available_at', 'id']);
  });
});

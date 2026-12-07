import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { LATEST_VERSION, MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-000000000009';
const PET = '01900000-0000-7000-8000-000000000002';
const RECORD = '01900000-0000-7000-8000-000000000003';
const DOSE = '01900000-0000-7000-8000-000000000010';
const LOG = '01900000-0000-7000-8000-000000000020';
const NOW = '2026-12-05T00:00:00.000Z';
const AT = '2026-12-05T12:00:00.000Z';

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
  await insert(
    'care_records',
    {
      id: RECORD,
      owner_id: OWNER,
      pet_id: PET,
      kind: 'PRESCRIPTION',
      occurrence_date: '2026-12-01',
      created_at: NOW,
      updated_at: NOW,
    },
    c,
  );
  await insert(
    'prescriptions',
    {
      record_id: RECORD,
      owner_id: OWNER,
      pet_id: PET,
      medication_name: 'Apoquel 16 mg',
      dose_instructions: '1 tablet with food',
      starts_on: '2026-12-01',
      schedule_mode: 'FIXED_DAILY',
      time_zone: 'Asia/Manila',
    },
    c,
  );
  await insert(
    'dose_occurrences',
    {
      id: DOSE,
      owner_id: OWNER,
      prescription_id: RECORD,
      scheduled_at_utc: AT,
      schedule_version: 1,
      created_at: NOW,
    },
    c,
  );
}

beforeEach(async () => {
  conn = openNodeConnection();
  await migrate(createDatabase(conn));
  await seed(conn);
});

const addLog = (cols: Record<string, SqlValue> = {}) =>
  insert('dose_logs', {
    id: LOG,
    owner_id: OWNER,
    dose_occurrence_id: DOSE,
    status: 'TAKEN',
    acted_at: AT,
    actor_owner_id: OWNER,
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });

describe('dose_logs (0009)', () => {
  it('accepts a valid row', async () => {
    expect(await conn.get('PRAGMA user_version')).toEqual({ user_version: LATEST_VERSION });
    await addLog();
    expect(await conn.get('SELECT status, note, version FROM dose_logs')).toEqual({
      status: 'TAKEN',
      note: null,
      version: 1,
    });
  });

  it('checks status, note and version', async () => {
    await expect(addLog({ status: 'MISSED' })).rejects.toThrow(/CHECK/);
    await expect(addLog({ note: 'x'.repeat(501) })).rejects.toThrow(/CHECK/);
    await expect(addLog({ note: '  ' })).rejects.toThrow(/CHECK/);
    await expect(addLog({ version: 0 })).rejects.toThrow(/CHECK/);
    await addLog({ note: 'x'.repeat(500) });
  });

  it('checks that the instants are ISO-8601 UTC with milliseconds', async () => {
    for (const bad of ['2026-12-05', '2026-12-05T10:00:00Z', '2026-02-30T10:00:00.000Z']) {
      await expect(addLog({ acted_at: bad })).rejects.toThrow(/CHECK/);
      await expect(addLog({ created_at: bad })).rejects.toThrow(/CHECK/);
      await expect(addLog({ updated_at: bad })).rejects.toThrow(/CHECK/);
    }
    await addLog({ acted_at: '2026-12-05T10:00:00.000Z' });
  });

  it('allows one log per dose', async () => {
    await addLog();
    await expect(addLog({ id: '01900000-0000-7000-8000-000000000021' })).rejects.toThrow(/UNIQUE/);
  });

  it("rejects another owner's dose and an unknown actor", async () => {
    await expect(addLog({ owner_id: OTHER_OWNER })).rejects.toThrow(/FOREIGN KEY/);
    await expect(addLog({ actor_owner_id: OTHER_OWNER })).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe('change_log after 0009', () => {
  const entry = (id: string, type: string, c: SqlConnection = conn) =>
    c.run(
      `INSERT INTO change_log (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
       VALUES (?, ?, ?, ?, 1, 'created', '["status"]', ?)`,
      [id, OWNER, type, LOG, NOW],
    );

  it('accepts dose_log and stays append-only', async () => {
    await entry('01900000-0000-7000-8000-0000000000a1', 'dose_log');
    await expect(entry('01900000-0000-7000-8000-0000000000a2', 'other')).rejects.toThrow(/CHECK/);
    await expect(conn.run("UPDATE change_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(conn.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });

  it('keeps every row written before 0009', async () => {
    const old = openNodeConnection();
    for (const m of MIGRATIONS.filter((m) => m.version <= 8)) await old.exec(m.sql);
    await old.exec('PRAGMA user_version = 8');
    await seed(old);
    await entry('01900000-0000-7000-8000-0000000000b1', 'pet', old);
    await entry('01900000-0000-7000-8000-0000000000b2', 'care_record', old);
    const before = await old.all('SELECT * FROM change_log ORDER BY id');

    expect((await migrate(createDatabase(old))).from).toBe(8);
    expect(await old.all('SELECT * FROM change_log ORDER BY id')).toEqual(before);
    await expect(old.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-000000000009';
const PET = '01900000-0000-7000-8000-000000000002';
const RECORD = '01900000-0000-7000-8000-000000000003';
const DOSE = '01900000-0000-7000-8000-000000000010';
const DOSE2 = '01900000-0000-7000-8000-000000000011';
const NOW = '2026-12-05T00:00:00.000Z';
const AT = '2026-12-05T12:00:00.000Z';

let conn: SqlConnection;

function insert(table: string, row: Record<string, SqlValue>) {
  const keys = Object.keys(row);
  return conn.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

beforeEach(async () => {
  conn = openNodeConnection();
  await migrate(createDatabase(conn));
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
  await insert('pets', {
    id: PET,
    owner_id: OWNER,
    name: 'Rex',
    species: 'DOG',
    created_at: NOW,
    updated_at: NOW,
  });
  await insert('care_records', {
    id: RECORD,
    owner_id: OWNER,
    pet_id: PET,
    kind: 'PRESCRIPTION',
    occurrence_date: '2026-12-01',
    created_at: NOW,
    updated_at: NOW,
  });
  await insert('prescriptions', {
    record_id: RECORD,
    owner_id: OWNER,
    pet_id: PET,
    medication_name: 'Apoquel 16 mg',
    dose_instructions: '1 tablet with food',
    starts_on: '2026-12-01',
    schedule_mode: 'FIXED_DAILY',
    time_zone: 'Asia/Manila',
  });
});

const addDose = (cols: Record<string, SqlValue> = {}) =>
  insert('dose_occurrences', {
    id: DOSE,
    owner_id: OWNER,
    prescription_id: RECORD,
    scheduled_at_utc: AT,
    schedule_version: 1,
    created_at: NOW,
    ...cols,
  });

describe('dose_occurrences (0008)', () => {
  it('is at version 8 and accepts a valid row', async () => {
    expect(
      (await conn.get<{ user_version: number }>('PRAGMA user_version'))!.user_version,
    ).toBeGreaterThanOrEqual(8);
    await addDose();
    expect(await conn.get('SELECT schedule_version, invalidated_at FROM dose_occurrences')).toEqual(
      { schedule_version: 1, invalidated_at: null },
    );
  });

  it('checks the id and the schedule version', async () => {
    await expect(addDose({ id: 'short' })).rejects.toThrow(/CHECK/);
    await expect(addDose({ schedule_version: 0 })).rejects.toThrow(/CHECK/);
  });

  it('allows one row per version and instant, invalidated or not', async () => {
    await addDose({ invalidated_at: NOW });
    await expect(addDose({ id: DOSE2 })).rejects.toThrow(/UNIQUE/);
  });

  it('allows only one valid dose per instant across versions', async () => {
    await addDose();
    await expect(addDose({ id: DOSE2, schedule_version: 2 })).rejects.toThrow(/UNIQUE/);
    await conn.run('UPDATE dose_occurrences SET invalidated_at = ? WHERE id = ?', [NOW, DOSE]);
    await addDose({ id: DOSE2, schedule_version: 2 });
  });

  it("rejects another owner's or an unknown prescription", async () => {
    await expect(addDose({ owner_id: OTHER_OWNER })).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      addDose({ prescription_id: '01900000-0000-7000-8000-0000000000ff' }),
    ).rejects.toThrow(/FOREIGN KEY/);
  });
});

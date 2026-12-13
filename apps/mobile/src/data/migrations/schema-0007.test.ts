import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-000000000009';
const PET = '01900000-0000-7000-8000-000000000002';
const RECORD = '01900000-0000-7000-8000-000000000003';
const TIME = '01900000-0000-7000-8000-000000000005';
const TIME2 = '01900000-0000-7000-8000-000000000006';
const NOW = '2026-12-05T00:00:00.000Z';

let conn: SqlConnection;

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
  await addParent(RECORD, 'PRESCRIPTION');
});

function insert(table: string, row: Record<string, SqlValue>) {
  const keys = Object.keys(row);
  return conn.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

const addParent = (id: string, kind: string) =>
  insert('care_records', {
    id,
    owner_id: OWNER,
    pet_id: PET,
    kind,
    occurrence_date: '2026-12-01',
    created_at: NOW,
    updated_at: NOW,
  });
const addPrescription = (cols: Record<string, SqlValue> = {}) =>
  insert('prescriptions', {
    record_id: RECORD,
    owner_id: OWNER,
    pet_id: PET,
    medication_name: 'Apoquel 16 mg',
    dose_instructions: '1 tablet with food',
    starts_on: '2026-12-01',
    schedule_mode: 'FIXED_DAILY',
    time_zone: 'Asia/Manila',
    ...cols,
  });
const addTime = (cols: Record<string, SqlValue> = {}) =>
  insert('prescription_times', {
    id: TIME,
    owner_id: OWNER,
    prescription_id: RECORD,
    local_time: '08:00:00',
    ...cols,
  });

describe('prescriptions', () => {
  it('accepts a full row', async () => {
    // Since 0015 the linked item must exist and be the owner's.
    await insert('inventory_items', {
      id: '01900000-0000-7000-8000-0000000000aa',
      owner_id: OWNER,
      name: 'Amoxicillin',
      category: 'MEDICATION',
      unit: 'TABLET',
      created_at: NOW,
      updated_at: NOW,
    });
    await addPrescription({
      prescriber_name: 'Dr Cruz',
      ends_on: '2026-12-14',
      follows_owner_zone: 0,
      inventory_item_id: '01900000-0000-7000-8000-0000000000aa',
      stopped_at: NOW,
      schedule_version: 3,
    });
  });

  it('applies the defaults to a minimal row', async () => {
    await addPrescription();
    expect(
      await conn.get(
        `SELECT kind, prescriber_name, ends_on, follows_owner_zone, inventory_item_id, stopped_at,
                schedule_version FROM prescriptions`,
      ),
    ).toEqual({
      kind: 'PRESCRIPTION',
      prescriber_name: null,
      ends_on: null,
      follows_owner_zone: 1,
      inventory_item_id: null,
      stopped_at: null,
      schedule_version: 1,
    });
  });

  it('rejects a parent of another kind', async () => {
    const VACCINE = '01900000-0000-7000-8000-000000000007';
    await addParent(VACCINE, 'VACCINE');
    await expect(addPrescription({ record_id: VACCINE })).rejects.toThrow(/FOREIGN KEY/);
  });

  it('rejects a subtype kind other than PRESCRIPTION', async () => {
    await expect(addPrescription({ kind: 'VACCINE' })).rejects.toThrow(/CHECK/);
  });

  it('checks the text lengths', async () => {
    await expect(addPrescription({ medication_name: '  ' })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ medication_name: '🐾'.repeat(151) })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ dose_instructions: 'a'.repeat(2001) })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ dose_instructions: ' ' })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ prescriber_name: '' })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ prescriber_name: 'a'.repeat(151) })).rejects.toThrow(/CHECK/);
    await addPrescription({
      medication_name: '🐾'.repeat(150),
      dose_instructions: 'a'.repeat(2000),
    });
  });

  it('checks the dates', async () => {
    for (const starts_on of ['2026-13-01', '2026-02-30', '2026-1-1']) {
      await expect(addPrescription({ starts_on })).rejects.toThrow(/CHECK/);
    }
    await expect(addPrescription({ ends_on: '2026-13-01' })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ ends_on: '2026-11-30' })).rejects.toThrow(/CHECK/);
    await addPrescription({ ends_on: '2026-12-01' });
  });

  it('checks the mode, zone, follow flag and schedule version', async () => {
    await expect(addPrescription({ schedule_mode: 'DAILY' })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ time_zone: '' })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ time_zone: 'a'.repeat(65) })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ follows_owner_zone: 2 })).rejects.toThrow(/CHECK/);
    await expect(addPrescription({ schedule_version: 0 })).rejects.toThrow(/CHECK/);
    for (const schedule_mode of ['AS_NEEDED', 'MANUAL']) {
      await conn.run('DELETE FROM prescriptions');
      await addPrescription({ schedule_mode });
    }
  });
});

describe('prescription_times', () => {
  beforeEach(() => addPrescription());

  it('accepts a whole-minute time', async () => {
    await addTime();
    await addTime({ id: TIME2, local_time: '23:59:00' });
  });

  it('rejects a time that is not HH:MM:00', async () => {
    for (const local_time of ['25:00:00', '09:00:30', '9:00', '09:00']) {
      await expect(addTime({ local_time })).rejects.toThrow(/CHECK/);
    }
  });

  it('rejects the same time twice for one prescription', async () => {
    await addTime();
    await expect(addTime({ id: TIME2 })).rejects.toThrow(/UNIQUE/);
  });

  it('needs a 36-character ID', async () => {
    await expect(addTime({ id: 'short' })).rejects.toThrow(/CHECK/);
  });

  it('needs the owner of the prescription (composite key)', async () => {
    await expect(addTime({ owner_id: OTHER_OWNER })).rejects.toThrow(/FOREIGN KEY/);
  });
});

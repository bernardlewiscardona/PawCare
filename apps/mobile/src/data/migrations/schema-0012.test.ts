import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const PET = '01900000-0000-7000-8000-000000000002';
const OTHER_PET = '01900000-0000-7000-8000-000000000003';
const RECORD = '01900000-0000-7000-8000-000000000040';
const NOW = '2026-12-09T00:00:00.000Z';
const START = '2027-01-10T09:00:00.000Z';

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
  for (const id of [PET, OTHER_PET]) {
    await insert('pets', {
      id,
      owner_id: OWNER,
      name: 'Rex',
      species: 'DOG',
      created_at: NOW,
      updated_at: NOW,
    });
  }
});

/** The care_records parent, then the appointments row with `cols` over a valid base. */
async function add(cols: Record<string, SqlValue> = {}, parentKind = 'APPOINTMENT') {
  await insert('care_records', {
    id: RECORD,
    owner_id: OWNER,
    pet_id: PET,
    kind: parentKind,
    occurrence_date: '2027-01-10',
    created_at: NOW,
    updated_at: NOW,
  });
  await insert('appointments', {
    record_id: RECORD,
    owner_id: OWNER,
    pet_id: PET,
    title: 'Checkup',
    provider_name: 'Harbor Vet',
    starts_at_utc: START,
    ends_at_utc: '2027-01-10T09:30:00.000Z',
    time_zone: 'Asia/Manila',
    ...cols,
  });
}

/** Expects the appointments insert to fail; the parent row is rolled back by a fresh test. */
async function rejects(cols: Record<string, SqlValue>, pattern = /CHECK/) {
  await expect(add(cols)).rejects.toThrow(pattern);
  await conn.run('DELETE FROM care_records');
}

describe('appointments (0012)', () => {
  it('accepts a valid row with its defaults', async () => {
    await add();
    expect(await conn.get('SELECT kind, status, schedule_version FROM appointments')).toEqual({
      kind: 'APPOINTMENT',
      status: 'PLANNED',
      schedule_version: 1,
    });
  });

  it('checks the title and provider', async () => {
    await rejects({ title: '   ' });
    await rejects({ title: 'x'.repeat(151) });
    await rejects({ provider_name: '' });
    await rejects({ provider_name: 'x'.repeat(151) });
    await add({ title: '🐶'.repeat(150), provider_name: 'x'.repeat(150) });
  });

  it('checks contact, location and notes', async () => {
    await rejects({ provider_contact: '' });
    await rejects({ provider_contact: 'x'.repeat(201) });
    await rejects({ location: '' });
    await rejects({ location: 'x'.repeat(501) });
    await rejects({ notes: 'x'.repeat(2001) });
    await add({ provider_contact: 'x'.repeat(200), location: 'x'.repeat(500), notes: '' });
  });

  it('checks the duration is 1–480 minutes', async () => {
    await rejects({ ends_at_utc: START });
    await rejects({ ends_at_utc: '2027-01-10T08:59:00.000Z' });
    await rejects({ ends_at_utc: '2027-01-10T17:01:00.000Z' });
    await add({ ends_at_utc: '2027-01-10T17:00:00.000Z' });
    await conn.run('DELETE FROM appointments');
    await conn.run('DELETE FROM care_records');
    await add({ ends_at_utc: '2027-01-10T09:01:00.000Z' });
  });

  it('checks instants are ISO UTC with milliseconds', async () => {
    await rejects({ starts_at_utc: '2027-01-10 09:00', ends_at_utc: '2027-01-10 09:30' });
    await rejects({ starts_at_utc: '2027-01-10T09:00:00Z', ends_at_utc: '2027-01-10T09:30:00Z' });
    await rejects({ time_zone: '' });
  });

  it('checks status, outcome, cancel reason and schedule version', async () => {
    await rejects({ status: 'BOOKED' });
    await rejects({ status: 'COMPLETED' });
    await rejects({ cancel_reason: 'Moved' });
    await rejects({ outcome_recorded_at: NOW, outcome_actor_id: OWNER });
    await rejects({ schedule_version: 0 });
    await rejects({
      status: 'COMPLETED',
      outcome_recorded_at: '2026-12-09 10:00',
      outcome_actor_id: OWNER,
    });
    await add({ status: 'CANCELED', cancel_reason: 'Moved' });
    await conn.run('DELETE FROM appointments');
    await conn.run('DELETE FROM care_records');
    await add({ status: 'COMPLETED', outcome_recorded_at: NOW, outcome_actor_id: OWNER });
  });

  it('needs a matching APPOINTMENT parent for the same pet', async () => {
    await rejects({ pet_id: OTHER_PET }, /FOREIGN KEY/);
    await expect(add({}, 'MEDICAL')).rejects.toThrow(/FOREIGN KEY/);
  });
});

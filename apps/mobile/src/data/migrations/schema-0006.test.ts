import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const OTHER_OWNER = '01900000-0000-7000-8000-000000000009';
const PET = '01900000-0000-7000-8000-000000000002';
const RECORD = '01900000-0000-7000-8000-000000000003';
const RECORD2 = '01900000-0000-7000-8000-000000000004';
const OTHER_RECORD = '01900000-0000-7000-8000-000000000008';
const SCHEDULE = '01900000-0000-7000-8000-000000000005';
const SCHEDULE2 = '01900000-0000-7000-8000-000000000006';
const OCC = '01900000-0000-7000-8000-000000000011';
const OCC2 = '01900000-0000-7000-8000-000000000012';
const NOW = '2026-12-04T00:00:00.000Z';

let conn: SqlConnection;

function insert(table: string, row: Record<string, SqlValue>) {
  const keys = Object.keys(row);
  return conn.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

const addParent = (id: string, kind: string, owner = OWNER, pet = PET) =>
  insert('care_records', {
    id,
    owner_id: owner,
    pet_id: pet,
    kind,
    occurrence_date: '2026-11-20',
    created_at: NOW,
    updated_at: NOW,
  });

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
  await addParent(RECORD, 'VACCINE');
  await addParent(RECORD2, 'VACCINE');
  await addParent('01900000-0000-7000-8000-000000000007', 'MEDICAL');
});

const schedule = (cols: Record<string, SqlValue> = {}) =>
  insert('reminder_schedules', {
    id: SCHEDULE,
    owner_id: OWNER,
    care_record_id: RECORD,
    care_record_kind: 'VACCINE',
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });

const occurrence = (cols: Record<string, SqlValue> = {}) =>
  insert('reminder_occurrences', {
    id: OCC,
    owner_id: OWNER,
    schedule_id: SCHEDULE,
    schedule_version: 1,
    occurrence_key: 'vaccine-due:x:2026-12-10',
    trigger_at_utc: '2026-12-03T01:00:00.000Z',
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });

describe('reminder_schedules', () => {
  it('inserts a VACCINE schedule with defaults', async () => {
    await schedule();
    expect(
      await conn.get(
        'SELECT enabled, suppressed_by_archive, schedule_version, version FROM reminder_schedules',
      ),
    ).toEqual({ enabled: 1, suppressed_by_archive: 0, schedule_version: 1, version: 1 });
  });

  it('accepts a NULL custom_reminder_id and inventory_alert_id (FK to missing tables settled)', async () => {
    await schedule({ custom_reminder_id: null, inventory_alert_id: null });
    expect(await conn.get('SELECT count(*) AS n FROM reminder_schedules')).toEqual({ n: 1 });
  });

  it('requires exactly one source', async () => {
    await expect(schedule({ care_record_id: null, care_record_kind: null })).rejects.toThrow(
      /CHECK/,
    );
    await expect(
      schedule({ custom_reminder_id: '01900000-0000-7000-8000-0000000000aa' }),
    ).rejects.toThrow(/CHECK/);
  });

  it('accepts a custom source on its own', async () => {
    await schedule({
      care_record_id: null,
      care_record_kind: null,
      custom_reminder_id: '01900000-0000-7000-8000-0000000000aa',
    });
  });

  it('needs the kind and the record together, and only reminder kinds', async () => {
    await expect(schedule({ care_record_kind: null })).rejects.toThrow(/CHECK/);
    await expect(
      schedule({
        care_record_id: null,
        care_record_kind: 'VACCINE',
        custom_reminder_id: '01900000-0000-7000-8000-0000000000aa',
      }),
    ).rejects.toThrow(/CHECK/);
    await expect(
      schedule({
        care_record_id: '01900000-0000-7000-8000-000000000007',
        care_record_kind: 'MEDICAL',
      }),
    ).rejects.toThrow(/CHECK/);
  });

  it('allows one schedule per record', async () => {
    await schedule();
    await expect(schedule({ id: SCHEDULE2 })).rejects.toThrow(/UNIQUE/);
  });

  it("rejects another owner's record", async () => {
    await conn.exec('DROP INDEX owners_single');
    await insert('owners', { id: OTHER_OWNER, created_at: NOW, updated_at: NOW });
    await insert('pets', {
      id: '01900000-0000-7000-8000-00000000000a',
      owner_id: OTHER_OWNER,
      name: 'Tom',
      species: 'CAT',
      created_at: NOW,
      updated_at: NOW,
    });
    await addParent(OTHER_RECORD, 'VACCINE', OTHER_OWNER, '01900000-0000-7000-8000-00000000000a');
    await expect(schedule({ care_record_id: OTHER_RECORD })).rejects.toThrow(/FOREIGN KEY/);
  });

  it('rejects a kind that does not match the record', async () => {
    await expect(schedule({ care_record_kind: 'PRESCRIPTION' })).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe('reminder_occurrences', () => {
  beforeEach(() => schedule());

  it('inserts with the PENDING default', async () => {
    await occurrence();
    expect(
      await conn.get('SELECT state, available_at, read_at, dismissed_at FROM reminder_occurrences'),
    ).toEqual({ state: 'PENDING', available_at: null, read_at: null, dismissed_at: null });
  });

  it('requires available_at when AVAILABLE', async () => {
    await expect(occurrence({ state: 'AVAILABLE' })).rejects.toThrow(/CHECK/);
    await occurrence({ state: 'AVAILABLE', available_at: NOW });
  });

  it('rejects an empty or 201-character key', async () => {
    await expect(occurrence({ occurrence_key: '' })).rejects.toThrow(/CHECK/);
    await expect(occurrence({ occurrence_key: 'k'.repeat(201) })).rejects.toThrow(/CHECK/);
    await occurrence({ occurrence_key: 'k'.repeat(200) });
  });

  it('rejects a repeated (schedule, version, key)', async () => {
    await occurrence();
    await expect(occurrence({ id: OCC2 })).rejects.toThrow(/UNIQUE/);
    await occurrence({ id: OCC2, schedule_version: 2 });
  });

  it('rejects an invalid state', async () => {
    await expect(occurrence({ state: 'DONE' })).rejects.toThrow(/CHECK/);
  });

  it('rejects an unknown schedule', async () => {
    await expect(occurrence({ schedule_id: SCHEDULE2 })).rejects.toThrow(/FOREIGN KEY/);
  });

  it('links a snoozed occurrence once and never to itself', async () => {
    await occurrence();
    await expect(
      occurrence({ id: OCC2, snoozed_from_id: OCC2, occurrence_key: 'b' }),
    ).rejects.toThrow(/CHECK/);
    await occurrence({ id: OCC2, snoozed_from_id: OCC, occurrence_key: 'b' });
    await expect(
      occurrence({
        id: '01900000-0000-7000-8000-000000000013',
        snoozed_from_id: OCC,
        occurrence_key: 'c',
      }),
    ).rejects.toThrow(/UNIQUE/);
  });
});

describe('notification_handoffs', () => {
  it('rejects a handoff for an unknown occurrence', async () => {
    await expect(
      insert('notification_handoffs', { occurrence_id: OCC, owner_id: OWNER, handed_at: NOW }),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it('records a handoff for a known occurrence', async () => {
    await schedule();
    await occurrence();
    await insert('notification_handoffs', { occurrence_id: OCC, owner_id: OWNER, handed_at: NOW });
  });
});

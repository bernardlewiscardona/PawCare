import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const PET = '01900000-0000-7000-8000-000000000002';
const OTHER_OWNER = '01900000-0000-7000-8000-00000000000a';
const OTHER_PET = '01900000-0000-7000-8000-00000000000b';
const OLD_LOG = '01900000-0000-7000-8000-000000000050';
const NOW = '2026-12-11T02:00:00.000Z';
const MB10 = 10_485_760;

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

async function addRecord(kind: string, ownerId = OWNER, petId = PET): Promise<string> {
  const id = newId();
  await insert('care_records', {
    id,
    owner_id: ownerId,
    pet_id: petId,
    kind,
    occurrence_date: '2026-12-08',
    created_at: NOW,
    updated_at: NOW,
  });
  return id;
}

async function addAsset(cols: Record<string, SqlValue> = {}, ownerId = OWNER): Promise<string> {
  const id = newId();
  await insert('file_assets', {
    id,
    owner_id: ownerId,
    storage_key: `attachments/${id}.pcf`,
    original_name: 'Lab.pdf',
    mime_type: null,
    size_bytes: 1000,
    purpose: 'ATTACHMENT',
    scan_status: 'PENDING_UPLOAD',
    created_at: NOW,
    updated_at: NOW,
    ...cols,
  });
  return id;
}

function link(recordId: string, kind: string, assetId: string, ownerId = OWNER) {
  return insert('attachments', {
    id: newId(),
    owner_id: ownerId,
    record_id: recordId,
    record_kind: kind,
    file_asset_id: assetId,
    created_at: NOW,
  });
}

// A phone on version 13 with one change-log row, then migrated to the latest.
beforeEach(async () => {
  conn = openNodeConnection();
  for (const m of MIGRATIONS.filter((m) => m.version <= 13)) {
    await conn.exec(m.sql);
    await conn.exec(`PRAGMA user_version = ${m.version}`);
  }
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
  await insert('pets', {
    id: PET,
    owner_id: OWNER,
    name: 'Rex',
    species: 'DOG',
    created_at: NOW,
    updated_at: NOW,
  });
  await insert('change_log', {
    id: OLD_LOG,
    owner_id: OWNER,
    entity_type: 'pet',
    entity_id: PET,
    entity_version: 1,
    action: 'pet.created',
    fields: '["name"]',
    occurred_at: NOW,
  });
  await migrate(createDatabase(conn));
});

describe('file_assets (0014)', () => {
  it('takes a file being added, with no type yet, and a checked one', async () => {
    await addAsset();
    await addAsset({ scan_status: 'CLEAN', mime_type: 'application/pdf' });
    await addAsset({ scan_status: 'SCANNING', mime_type: null });
    await addAsset({ scan_status: 'FAILED' });
  });

  it('needs a type once Clean, and only the three types', async () => {
    await expect(addAsset({ scan_status: 'CLEAN', mime_type: null })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ mime_type: 'image/heic' })).rejects.toThrow(/CHECK/);
  });

  it('keeps sizes within 1 byte to 10 MB except for a file rejected for its size', async () => {
    await addAsset({ size_bytes: 1 });
    await addAsset({ size_bytes: MB10 });
    await expect(addAsset({ size_bytes: 0 })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ size_bytes: MB10 + 1 })).rejects.toThrow(/CHECK/);
    await addAsset({ size_bytes: 0, scan_status: 'REJECTED', reject_reason: 'SIZE' });
    await addAsset({ size_bytes: MB10 + 1, scan_status: 'REJECTED', reject_reason: 'SIZE' });
    await expect(
      addAsset({ size_bytes: MB10 + 1, scan_status: 'REJECTED', reject_reason: 'TYPE' }),
    ).rejects.toThrow(/CHECK/);
  });

  it('pairs a reject reason with the Rejected state', async () => {
    await addAsset({ scan_status: 'REJECTED', reject_reason: 'DAMAGED' });
    await expect(addAsset({ scan_status: 'REJECTED' })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ reject_reason: 'TYPE' })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ scan_status: 'REJECTED', reject_reason: 'VIRUS' })).rejects.toThrow(
      /CHECK/,
    );
  });

  it('allows profile images as JPEG or PNG only', async () => {
    await addAsset({ purpose: 'PET_PHOTO', mime_type: 'image/png' });
    await expect(addAsset({ purpose: 'PET_PHOTO', mime_type: 'application/pdf' })).rejects.toThrow(
      /CHECK/,
    );
    await expect(addAsset({ purpose: 'BANNER' })).rejects.toThrow(/CHECK/);
  });

  it('checks the name, the storage key and the version', async () => {
    await expect(addAsset({ original_name: '   ' })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ original_name: 'a'.repeat(256) })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ storage_key: '' })).rejects.toThrow(/CHECK/);
    await expect(addAsset({ version: 0 })).rejects.toThrow(/CHECK/);
    const id = await addAsset();
    await expect(addAsset({ storage_key: `attachments/${id}.pcf` })).rejects.toThrow(/UNIQUE/);
  });
});

describe('attachments (0014)', () => {
  it('links a file to a medical, vaccine or prescription record', async () => {
    for (const kind of ['MEDICAL', 'VACCINE', 'PRESCRIPTION']) {
      await link(await addRecord(kind), kind, await addAsset());
    }
  });

  it('refuses appointments and a kind that does not match the record', async () => {
    const visit = await addRecord('APPOINTMENT');
    await expect(link(visit, 'APPOINTMENT', await addAsset())).rejects.toThrow(/CHECK/);
    const medical = await addRecord('MEDICAL');
    await expect(link(medical, 'VACCINE', await addAsset())).rejects.toThrow(/FOREIGN KEY/);
  });

  it('links a file once', async () => {
    const asset = await addAsset();
    await link(await addRecord('MEDICAL'), 'MEDICAL', asset);
    await expect(link(await addRecord('MEDICAL'), 'MEDICAL', asset)).rejects.toThrow(/UNIQUE/);
  });

  it("refuses another owner's record or file", async () => {
    await conn.exec('DROP INDEX owners_single');
    await insert('owners', { id: OTHER_OWNER, created_at: NOW, updated_at: NOW });
    await insert('pets', {
      id: OTHER_PET,
      owner_id: OTHER_OWNER,
      name: 'Max',
      species: 'CAT',
      created_at: NOW,
      updated_at: NOW,
    });
    const theirRecord = await addRecord('MEDICAL', OTHER_OWNER, OTHER_PET);
    const theirAsset = await addAsset({}, OTHER_OWNER);
    await expect(link(theirRecord, 'MEDICAL', await addAsset())).rejects.toThrow(/FOREIGN KEY/);
    await expect(link(await addRecord('MEDICAL'), 'MEDICAL', theirAsset)).rejects.toThrow(
      /FOREIGN KEY/,
    );
  });

  it('indexes a record’s files', async () => {
    const columns = await conn.all<{ name: string }>(
      "SELECT name FROM pragma_index_info('attachments_owner_record') ORDER BY seqno",
    );
    expect(columns.map((c) => c.name)).toEqual(['owner_id', 'record_id']);
  });
});

describe('change_log (0014)', () => {
  const log = (entityType: string) =>
    insert('change_log', {
      id: newId(),
      owner_id: OWNER,
      entity_type: entityType,
      entity_id: newId(),
      entity_version: 1,
      action: `${entityType}.created`,
      fields: '[]',
      occurred_at: NOW,
    });

  it('keeps earlier rows and takes file assets and attachments', async () => {
    expect(await conn.get('SELECT action FROM change_log WHERE id = ?', [OLD_LOG])).toEqual({
      action: 'pet.created',
    });
    await log('file_asset');
    await log('attachment');
    await expect(log('file')).rejects.toThrow(/CHECK/);
  });

  it('stays append-only', async () => {
    await expect(conn.run("UPDATE change_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(conn.run('DELETE FROM change_log')).rejects.toThrow(/append-only/);
  });
});

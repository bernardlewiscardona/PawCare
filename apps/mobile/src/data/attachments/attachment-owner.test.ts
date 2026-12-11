import { describe, expect, it } from 'vitest';
import { addOtherOwnerPet } from '../testing/test-data';
import { attachmentSetup, rejection } from '../testing/attachment-setup';
import { PDF } from '../testing/file-fixtures';

const THEIR_RECORD = '01900000-0000-7000-8000-0000000000c1';
const THEIR_ASSET = '01900000-0000-7000-8000-0000000000c2';
const THEIR_ATTACHMENT = '01900000-0000-7000-8000-0000000000c3';
const AT = '2026-11-24T00:00:00.000Z';

/** Another owner's Ready and Failed attachments, written directly (the phone holds one owner). */
async function theirAttachment(t: Awaited<ReturnType<typeof attachmentSetup>>, status: string) {
  const other = await addOtherOwnerPet(t.db);
  await t.db.write(['care_records', 'file_assets', 'attachments'], async (c) => {
    await c.run(
      `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
       VALUES (?, ?, ?, 'MEDICAL', '2026-11-20', ?, ?)`,
      [THEIR_RECORD, other.ownerId, other.petId, AT, AT],
    );
    await c.run(
      `INSERT INTO file_assets (id, owner_id, storage_key, original_name, mime_type, size_bytes,
         purpose, scan_status, created_at, updated_at)
       VALUES (?, ?, ?, 'Their.pdf', 'application/pdf', 10, 'ATTACHMENT', ?, ?, ?)`,
      [THEIR_ASSET, other.ownerId, `attachments/${THEIR_ASSET}.pcf`, status, AT, AT],
    );
    await c.run(
      `INSERT INTO attachments (id, owner_id, record_id, record_kind, file_asset_id, created_at)
       VALUES (?, ?, ?, 'MEDICAL', ?, ?)`,
      [THEIR_ATTACHMENT, other.ownerId, THEIR_RECORD, THEIR_ASSET, AT],
    );
  });
}

const snapshot = (t: Awaited<ReturnType<typeof attachmentSetup>>) =>
  t.db.read(async (c) => ({
    assets: await c.all('SELECT * FROM file_assets ORDER BY id'),
    logs: await c.all('SELECT id FROM change_log ORDER BY rowid'),
  }));

describe("attachments: another owner's files", () => {
  it('are not found by get, open, remove or retry, and nothing is written', async () => {
    for (const status of ['CLEAN', 'FAILED']) {
      const t = await attachmentSetup();
      await theirAttachment(t, status);
      const before = await snapshot(t);
      const attempts = [
        t.attachments.get(THEIR_ATTACHMENT),
        t.attachments.open(THEIR_ATTACHMENT),
        t.attachments.remove({ id: THEIR_ATTACHMENT, version: 1 }),
        t.attachments.retry({ id: THEIR_ATTACHMENT, version: 1, sourceUri: t.source('a', PDF) }),
      ];
      for (const attempt of attempts) {
        const e = await rejection(attempt);
        expect([e.code, e.details]).toEqual(['NOT_FOUND', null]);
      }
      expect(await t.attachments.listForRecord(THEIR_RECORD)).toEqual([]);
      expect(await snapshot(t)).toEqual(before);
    }
  });

  it("aren't touched by the sweep", async () => {
    const t = await attachmentSetup();
    await theirAttachment(t, 'SCANNING');
    const before = await snapshot(t);
    await t.attachments.sweep();
    expect(await snapshot(t)).toEqual(before);
    const row = await t.db.read((c) =>
      c.get('SELECT scan_status FROM file_assets WHERE id = ?', [THEIR_ASSET]),
    );
    expect(row).toEqual({ scan_status: 'SCANNING' });
  });
});

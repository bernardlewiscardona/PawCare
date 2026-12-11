import { describe, expect, it } from 'vitest';
import { attachmentSetup, rejection } from '../testing/attachment-setup';
import { PDF } from '../testing/file-fixtures';
import type { Attachment } from '../types';

const STALE = 'This file was changed elsewhere. Review the latest version and try again.';

describe('attachments: remove', () => {
  it('hides the file for good and keeps its encrypted bytes', async () => {
    const t = await attachmentSetup();
    const file = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    const storedBefore = [...t.files.stored().keys()];

    expect(await t.attachments.remove({ id: file.id, version: 1 })).toBeNull();

    expect((await rejection(t.attachments.get(file.id))).code).toBe('NOT_FOUND');
    expect(await t.attachments.listForRecord(t.medical.id)).toEqual([]);
    expect([...t.files.stored().keys()]).toEqual(storedBefore);
    const row = await t.db.read((c) =>
      c.get<{ version: number; removed_at: string }>(
        'SELECT f.version, f.removed_at FROM file_assets f JOIN attachments a ON a.file_asset_id = f.id WHERE a.id = ?',
        [file.id],
      ),
    );
    expect(row).toEqual({ version: 2, removed_at: '2026-11-24T08:00:00.000Z' });
    expect((await t.logs()).at(-1)).toEqual({
      entity_type: 'file_asset',
      action: 'file_asset.removed',
      fields: '["removed_at","version"]',
      entity_version: 2,
    });
  });

  it('removes rejected and failed files', async () => {
    const t = await attachmentSetup();
    const rejected = (await t.attach(t.medical.id, 'Bad.pdf', new TextEncoder().encode('nope')))!;
    t.files.failWritesAfter(5);
    const failed = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    expect([rejected.state, failed.state]).toEqual(['REJECTED', 'FAILED']);
    for (const file of [rejected, failed]) {
      expect(await t.attachments.remove({ id: file.id, version: 1 })).toBeNull();
    }
    expect(await t.attachments.listForRecord(t.medical.id)).toEqual([]);
  });

  it('frees a place in the limit', async () => {
    const t = await attachmentSetup();
    const files: Attachment[] = [];
    for (const n of [1, 2, 3, 4, 5]) files.push((await t.attach(t.medical.id, `${n}.pdf`, PDF))!);
    expect((await rejection(t.attach(t.medical.id, '6.pdf', PDF))).code).toBe('VALIDATION_FAILED');
    await t.attachments.remove({ id: files[0]!.id, version: 1 });
    expect(await t.attach(t.medical.id, '6.pdf', PDF)).toMatchObject({ state: 'READY' });
  });

  it('refuses a stale version, returning the current file', async () => {
    const t = await attachmentSetup();
    const file = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    const e = await rejection(t.attachments.remove({ id: file.id, version: 2 }));
    expect([e.code, e.message]).toEqual(['CONFLICT', STALE]);
    expect((e.details as { current: Attachment }).current).toEqual(file);
  });

  it('does nothing more for a file already removed', async () => {
    const t = await attachmentSetup();
    const file = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    await t.attachments.remove({ id: file.id, version: 1 });
    const before = (await t.logs()).length;
    expect(await t.attachments.remove({ id: file.id, version: 1 })).toBeNull();
    expect(await t.logs()).toHaveLength(before);
  });

  it("refuses unknown files and archived pets' records", async () => {
    const t = await attachmentSetup();
    expect(
      (
        await rejection(
          t.attachments.remove({ id: '01900000-0000-7000-8000-0000000000ff', version: 1 }),
        )
      ).code,
    ).toBe('NOT_FOUND');
    const onMedical = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    await t.pets.archive({ id: t.pet.id, version: 1 });
    expect((await rejection(t.attachments.remove({ id: onMedical.id, version: 1 }))).code).toBe(
      'NOT_FOUND',
    );
  });

  it("removes a voided record's file, so a wrong document can still be taken off", async () => {
    const t = await attachmentSetup();
    const onVaccine = (await t.attach(t.vaccine.id, 'Card.pdf', PDF))!;
    await t.vaccines.void({ id: t.vaccine.id, version: 1, reason: 'Wrong pet' });
    expect(await t.attachments.remove({ id: onVaccine.id, version: 1 })).toBeNull();
    expect(await t.attachments.listForRecord(t.vaccine.id)).toEqual([]);
    expect((await t.logs()).at(-1)?.action).toBe('file_asset.removed');
  });

  it('still refuses a stale removal on a voided record', async () => {
    const t = await attachmentSetup();
    const onVaccine = (await t.attach(t.vaccine.id, 'Card.pdf', PDF))!;
    await t.vaccines.void({ id: t.vaccine.id, version: 1, reason: 'Wrong pet' });
    const e = await rejection(t.attachments.remove({ id: onVaccine.id, version: 2 }));
    expect([e.code, e.message]).toEqual(['CONFLICT', STALE]);
  });

  it("still lists a voided record's and an archived pet's files", async () => {
    const t = await attachmentSetup();
    const onVaccine = (await t.attach(t.vaccine.id, 'Card.pdf', PDF))!;
    const onMedical = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    await t.vaccines.void({ id: t.vaccine.id, version: 1, reason: 'Wrong pet' });
    await t.pets.archive({ id: t.pet.id, version: 1 });
    expect(await t.attachments.listForRecord(t.vaccine.id)).toEqual([onVaccine]);
    expect(await t.attachments.listForRecord(t.medical.id)).toEqual([onMedical]);
    expect(await t.attachments.get(onMedical.id)).toEqual(onMedical);
  });

  it('lists nothing for an unknown record', async () => {
    const t = await attachmentSetup();
    expect(await t.attachments.listForRecord('nope')).toEqual([]);
    expect(await t.attachments.listForRecord('01900000-0000-7000-8000-0000000000ff')).toEqual([]);
  });
});

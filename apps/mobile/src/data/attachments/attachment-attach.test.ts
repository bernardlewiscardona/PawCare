import { afterEach, describe, expect, it, vi } from 'vitest';
import { addOtherOwnerPet } from '../testing/test-data';
import { attachmentSetup, fieldsOf, rejection } from '../testing/attachment-setup';
import { CHUNK_BYTES, JPEG, PDF, PNG, decryptStored, pdfOfSize } from '../testing/file-fixtures';
import { FILES_KEY_NAME } from './file-cipher';

const LIMIT = ['A record can hold up to 5 files. Remove one to add another.'];
const NAME = ['Enter a file name of 1 to 255 characters, without slashes.'];
const VOIDED = "This record was voided. Files can't be added or changed.";

afterEach(() => vi.restoreAllMocks());

describe('attachments: attach', () => {
  it('attaches a JPEG, a PNG and a PDF to each kind of record', async () => {
    const t = await attachmentSetup();
    for (const record of [t.medical, t.vaccine, t.prescription]) {
      const files = [
        await t.attach(record.id, 'Photo.jpg', JPEG),
        await t.attach(record.id, 'Scan.png', PNG),
        await t.attach(record.id, 'Lab.pdf', PDF),
      ];
      expect(files.map((f) => [f?.state, f?.mimeType, f?.sizeBytes, f?.version])).toEqual([
        ['READY', 'image/jpeg', JPEG.length, 1],
        ['READY', 'image/png', PNG.length, 1],
        ['READY', 'application/pdf', PDF.length, 1],
      ]);
      expect(await t.attachments.listForRecord(record.id)).toEqual(files);
      expect(await t.attachments.get(files[0]!.id)).toEqual(files[0]);
    }
    const [first] = await t.attachments.listForRecord(t.vaccine.id);
    expect(first).toMatchObject({
      recordId: t.vaccine.id,
      recordKind: 'VACCINE',
      name: 'Photo.jpg',
      rejectReason: null,
      createdAt: '2026-11-24T08:00:00.000Z',
    });
  });

  it('stores the file encrypted, and the bytes decide its type', async () => {
    const t = await attachmentSetup();
    const file = await t.attach(t.medical.id, 'Not really.pdf', PNG);
    expect(file).toMatchObject({ state: 'READY', mimeType: 'image/png' });
    const assetId = await t.db.read((c) =>
      c.get<{ file_asset_id: string }>('SELECT file_asset_id FROM attachments WHERE id = ?', [
        file!.id,
      ]),
    );
    const stored = t.files.stored().get(`attachments/${assetId!.file_asset_id}.pcf`)!;
    expect(Buffer.from(stored).indexOf(Buffer.from(PNG.subarray(8, 24)))).toBe(-1);
    const key = t.files.keyStore().get(FILES_KEY_NAME)!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(decryptStored(stored, key, assetId!.file_asset_id)).toEqual(PNG);
  });

  it('reports progress, ending at 1', async () => {
    const t = await attachmentSetup();
    const progress: number[] = [];
    await t.attachments.attach(
      {
        recordId: t.medical.id,
        name: 'Big.pdf',
        sourceUri: t.source('Big.pdf', pdfOfSize(3 * CHUNK_BYTES + 5)),
      },
      { onProgress: (f) => progress.push(f) },
    );
    expect(progress).toHaveLength(4);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
  });

  it('logs field names only, and never the file name', async () => {
    const t = await attachmentSetup();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const before = (await t.logs()).length;
    await t.attach(t.medical.id, 'Rabies – Max.pdf', PDF);
    const logs = (await t.logs()).slice(before);
    expect(logs.slice(0, 2)).toEqual([
      {
        entity_type: 'file_asset',
        action: 'file_asset.created',
        fields: '["storage_key","original_name","mime_type","size_bytes","purpose","scan_status"]',
        entity_version: 1,
      },
      {
        entity_type: 'attachment',
        action: 'attachment.created',
        fields: '["record_id","record_kind","file_asset_id"]',
        entity_version: 1,
      },
    ]);
    expect(logs.slice(2).map((l) => l.action)).toContain('file_asset.checked');
    expect(JSON.stringify(logs)).not.toContain('Rabies');
    for (const spy of spies) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain('Rabies');
    }
  });

  it('holds five files per record, counting failed and rejected ones', async () => {
    const t = await attachmentSetup();
    await t.attach(t.medical.id, 'a.pdf', PDF);
    await t.attach(t.medical.id, 'b.exe', new TextEncoder().encode('MZ not a pdf'));
    const failing = t.source('c.pdf', PDF);
    t.files.failSourceAfter(failing, 4);
    expect(
      await t.attachments.attach({ recordId: t.medical.id, name: 'c.pdf', sourceUri: failing }),
    ).toMatchObject({ state: 'FAILED' });
    await t.attach(t.medical.id, 'd.pdf', PDF);
    // Two at once for the fifth place: exactly one gets it.
    const results = await Promise.allSettled([
      t.attach(t.medical.id, 'e.pdf', PDF),
      t.attach(t.medical.id, 'f.pdf', PDF),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(refused.reason)).toEqual({ recordId: LIMIT });
    expect(await t.attachments.listForRecord(t.medical.id)).toHaveLength(5);
    // Other records keep their own five.
    expect(await t.attach(t.vaccine.id, 'g.pdf', PDF)).toMatchObject({ state: 'READY' });
  });

  it('refuses records the owner cannot attach to', async () => {
    const t = await attachmentSetup();
    const visit = await t.appointments.create({
      petId: t.pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate: '2027-07-15',
      startTime: '09:00',
      timeZone: 'Asia/Manila',
      durationMinutes: 30,
    });
    const other = await addOtherOwnerPet(t.db);
    const theirs = '01900000-0000-7000-8000-0000000000c1';
    await t.db.write(['care_records'], (c) =>
      c.run(
        `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
         VALUES (?, ?, ?, 'MEDICAL', '2026-11-20', ?, ?)`,
        [
          theirs,
          other.ownerId,
          other.petId,
          '2026-11-24T00:00:00.000Z',
          '2026-11-24T00:00:00.000Z',
        ],
      ),
    );
    for (const recordId of [
      'not-a-uuid',
      '01900000-0000-7000-8000-0000000000ff',
      theirs,
      visit.id,
    ]) {
      expect((await rejection(t.attach(recordId, 'Lab.pdf', PDF))).code).toBe('NOT_FOUND');
    }
    const assets = await t.db.read((c) => c.all('SELECT id FROM file_assets'));
    expect(assets).toEqual([]);
  });

  it("refuses a voided record and an archived pet's record", async () => {
    const t = await attachmentSetup();
    await t.vaccines.void({ id: t.vaccine.id, version: 1, reason: 'Wrong pet' });
    const e = await rejection(t.attach(t.vaccine.id, 'Lab.pdf', PDF));
    expect([e.code, e.message]).toEqual(['CONFLICT', VOIDED]);
    await t.pets.archive({ id: t.pet.id, version: 1 });
    expect((await rejection(t.attach(t.medical.id, 'Lab.pdf', PDF))).code).toBe('NOT_FOUND');
  });

  it('checks the name and the input', async () => {
    const t = await attachmentSetup();
    const e = await rejection(t.attach(t.medical.id, 'a/b.pdf', PDF));
    expect(fieldsOf(e)).toEqual({ name: NAME });
    const shape = await rejection(
      t.attachments.attach({ recordId: 1, sourceUri: null, extra: true } as never),
    );
    expect(Object.keys(fieldsOf(shape)).sort()).toEqual(['extra', 'name', 'recordId', 'sourceUri']);
  });

  it('refuses a source that cannot be read, writing nothing', async () => {
    const t = await attachmentSetup();
    const e = await rejection(
      t.attachments.attach({
        recordId: t.medical.id,
        name: 'Gone.pdf',
        sourceUri: 'file:///cache/DocumentPicker/gone.pdf',
      }),
    );
    expect(fieldsOf(e)).toEqual({ sourceUri: ["This file can't be read. Choose it again."] });
    expect(await t.db.read((c) => c.all('SELECT id FROM file_assets'))).toEqual([]);
  });

  it('makes one files key when the first files are attached together', async () => {
    const t = await attachmentSetup();
    t.files.slowKeys(5);
    const files = await Promise.all([
      t.attach(t.medical.id, 'a.pdf', PDF),
      t.attach(t.vaccine.id, 'b.pdf', PDF),
      t.attach(t.prescription.id, 'c.pdf', PDF),
    ]);
    for (const file of files) {
      expect(file?.state).toBe('READY');
      expect((await t.attachments.open(file!.id)).mimeType).toBe('application/pdf');
    }
  });

  it('discards the picker copy once the file is taken in', async () => {
    const t = await attachmentSetup();
    const uri = t.source('Lab.pdf', PDF);
    await t.attachments.attach({ recordId: t.medical.id, name: 'Lab.pdf', sourceUri: uri });
    expect(t.files.sourceExists(uri)).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentSetup, rejection } from '../testing/attachment-setup';
import { CHUNK_BYTES, JPEG, PDF, PNG, bytes, pdfOfSize } from '../testing/file-fixtures';

const STALE = 'This file was changed elsewhere. Review the latest version and try again.';
const RETRY_ONLY_FAILED = "Only a file that couldn't be added can be tried again.";
const VOIDED = "This record was voided. Files can't be added or changed.";
const MB10 = 10_485_760;

// Failures log their class name; keep the test output quiet.
beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

describe('attachments: rejected files', () => {
  it('rejects an empty or too large file without reading it', async () => {
    const t = await attachmentSetup();
    for (const size of [0, MB10 + 1]) {
      const uri = t.source('Big.pdf', new Uint8Array(size));
      const file = await t.attachments.attach({
        recordId: t.medical.id,
        name: 'Big.pdf',
        sourceUri: uri,
      });
      expect(file).toMatchObject({
        state: 'REJECTED',
        rejectReason: 'SIZE',
        sizeBytes: size,
        mimeType: null,
      });
      expect(t.files.sourceOpens(uri)).toBe(0);
      const created = (await t.logs()).filter((l) => l.action === 'file_asset.created').at(-1);
      expect(created?.fields).toBe(
        '["storage_key","original_name","mime_type","size_bytes","purpose","scan_status","reject_reason"]',
      );
    }
  });

  it('takes a file of exactly 10 MB', async () => {
    const t = await attachmentSetup();
    expect(await t.attach(t.medical.id, 'Ten.pdf', pdfOfSize(MB10))).toMatchObject({
      state: 'READY',
      sizeBytes: MB10,
    });
  });

  it.each([
    ['a corrupt PDF', 'Lab.pdf', bytes('%PDF-1.7\n1 0 obj\n<<>>\n')],
    ['a truncated JPEG', 'Photo.jpg', JPEG.slice(0, -2)],
    ['a PNG without its end', 'Scan.png', PNG.slice(0, -12)],
  ])('rejects %s as damaged', async (_, name, file) => {
    const t = await attachmentSetup();
    expect(await t.attach(t.medical.id, name, file)).toMatchObject({
      state: 'REJECTED',
      rejectReason: 'DAMAGED',
    });
    expect(t.files.parts()).toEqual([]);
    expect(t.files.stored().size).toBe(0);
  });

  it.each([
    ['an executable named .jpg', 'Photo.jpg', bytes('MZ', [0x90, 0, 3, 0, 0, 0])],
    ['HTML named .pdf', 'Lab.pdf', bytes('<html><script>x()</script></html>')],
  ])('rejects %s as the wrong type', async (_, name, file) => {
    const t = await attachmentSetup();
    expect(await t.attach(t.medical.id, name, file)).toMatchObject({
      state: 'REJECTED',
      rejectReason: 'TYPE',
      mimeType: null,
    });
    expect(t.files.parts()).toEqual([]);
    expect(t.files.stored().size).toBe(0);
  });
});

describe('attachments: failed files and retry', () => {
  it('fails when the source stops part way, leaving nothing behind', async () => {
    const t = await attachmentSetup();
    const uri = t.source('Lab.pdf', pdfOfSize(3 * CHUNK_BYTES));
    t.files.failSourceAfter(uri, CHUNK_BYTES + 10);
    const file = await t.attachments.attach({
      recordId: t.medical.id,
      name: 'Lab.pdf',
      sourceUri: uri,
    });
    expect(file).toMatchObject({ state: 'FAILED', version: 1, rejectReason: null });
    expect(t.files.parts()).toEqual([]);
    expect(t.files.stored().size).toBe(0);
  });

  it('fails when the phone runs out of space, then a retry adds it', async () => {
    const t = await attachmentSetup();
    t.files.failWritesAfter(100);
    const failed = (await t.attach(t.medical.id, 'Lab.pdf', pdfOfSize(2 * CHUNK_BYTES)))!;
    expect(failed.state).toBe('FAILED');
    expect(t.files.parts()).toEqual([]);

    t.files.failWritesAfter(null);
    const progress: number[] = [];
    const retried = await t.attachments.retry(
      { id: failed.id, version: 1, sourceUri: t.source('Lab.pdf', PDF) },
      { onProgress: (f) => progress.push(f) },
    );
    expect(retried).toMatchObject({
      id: failed.id,
      state: 'READY',
      version: 2,
      mimeType: 'application/pdf',
    });
    expect(progress.at(-1)).toBe(1);
    const actions = (await t.logs()).map((l) => l.action);
    expect(actions).toContain('file_asset.retried');
    expect((await t.logs()).find((l) => l.action === 'file_asset.retried')).toMatchObject({
      fields: '["scan_status","reject_reason","mime_type","size_bytes","version"]',
      entity_version: 2,
    });
  });

  it('can rename on retry', async () => {
    const t = await attachmentSetup();
    t.files.failWritesAfter(10);
    const failed = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    t.files.failWritesAfter(null);
    expect(
      await t.attachments.retry({
        id: failed.id,
        version: 1,
        sourceUri: t.source('x', PDF),
        name: 'Labs.pdf',
      }),
    ).toMatchObject({ name: 'Labs.pdf', state: 'READY' });
    expect((await t.logs()).find((l) => l.action === 'file_asset.retried')?.fields).toBe(
      '["scan_status","reject_reason","mime_type","size_bytes","original_name","version"]',
    );
  });

  it('retries only a failed file, at its current version, on a record that takes files', async () => {
    const t = await attachmentSetup();
    t.files.failWritesAfter(10);
    const failed = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    t.files.failWritesAfter(null);
    const ready = (await t.attach(t.medical.id, 'Ok.pdf', PDF))!;
    const rejected = (await t.attach(t.medical.id, 'Bad.pdf', bytes('nope')))!;

    let e = await rejection(
      t.attachments.retry({ id: failed.id, version: 2, sourceUri: t.source('a', PDF) }),
    );
    expect([e.code, e.message]).toEqual(['CONFLICT', STALE]);
    for (const file of [ready, rejected]) {
      e = await rejection(
        t.attachments.retry({ id: file.id, version: 1, sourceUri: t.source('a', PDF) }),
      );
      expect([e.code, e.message]).toEqual(['CONFLICT', RETRY_ONLY_FAILED]);
    }
    await t.medicalRepo.void({ id: t.medical.id, version: 1, reason: 'Wrong pet' });
    e = await rejection(
      t.attachments.retry({ id: failed.id, version: 1, sourceUri: t.source('a', PDF) }),
    );
    expect([e.code, e.message]).toEqual(['CONFLICT', VOIDED]);
  });

  it('refuses an unknown file', async () => {
    const t = await attachmentSetup();
    const e = await rejection(
      t.attachments.retry({
        id: '01900000-0000-7000-8000-0000000000ff',
        version: 1,
        sourceUri: t.source('a', PDF),
      }),
    );
    expect(e.code).toBe('NOT_FOUND');
  });
});

describe('attachments: removed while being added', () => {
  it('stops, keeps nothing and never becomes Ready', async () => {
    const t = await attachmentSetup();
    let removal: Promise<unknown> | undefined;
    const result = await t.attachments.attach(
      {
        recordId: t.medical.id,
        name: 'Lab.pdf',
        sourceUri: t.source('Lab.pdf', pdfOfSize(3 * CHUNK_BYTES)),
      },
      {
        onProgress: () => {
          removal ??= t.attachments
            .listForRecord(t.medical.id)
            .then(([file]) => t.attachments.remove({ id: file!.id, version: 1 }));
        },
      },
    );
    await removal;
    expect(result).toBeNull();
    expect(await t.attachments.listForRecord(t.medical.id)).toEqual([]);
    expect(t.files.parts()).toEqual([]);
    expect(t.files.stored().size).toBe(0);
    const checked = (await t.logs()).filter((l) => l.action === 'file_asset.checked');
    expect(checked).toEqual([]);
  });

  it('stops reading a long file part way', async () => {
    const t = await attachmentSetup();
    let removal: Promise<unknown> | undefined;
    const progress: number[] = [];
    await t.attachments.attach(
      {
        recordId: t.medical.id,
        name: 'Big.pdf',
        sourceUri: t.source('Big.pdf', pdfOfSize(40 * CHUNK_BYTES)),
      },
      {
        onProgress: (f) => {
          progress.push(f);
          removal ??= t.attachments
            .listForRecord(t.medical.id)
            .then(([file]) => t.attachments.remove({ id: file!.id, version: 1 }));
        },
      },
    );
    await removal;
    expect(Math.max(...progress)).toBeLessThan(1);
    expect(t.files.parts()).toEqual([]);
  });
});

describe('attachments: removed while being checked', () => {
  it('keeps no stored file when removed after the check started', async () => {
    const t = await attachmentSetup();
    let id: string | undefined;
    let removal: Promise<unknown> | undefined;
    // Right after the CHECKING write commits, remove the file before the pipeline goes on.
    const off = t.db.subscribe((tables) => {
      if (id && !removal && tables.has('file_assets')) {
        removal = t.attachments.remove({ id, version: 1 });
      }
    });
    const result = await t.attachments.attach(
      {
        recordId: t.medical.id,
        name: 'Lab.pdf',
        sourceUri: t.source('Lab.pdf', pdfOfSize(3 * CHUNK_BYTES)),
      },
      {
        onProgress: () => {
          void t.attachments.listForRecord(t.medical.id).then(([file]) => {
            id ??= file?.id;
          });
        },
      },
    );
    off();
    await removal;
    expect(result).toBeNull();
    expect(t.files.stored().size).toBe(0);
    expect(t.files.parts()).toEqual([]);
  });
});

describe('attachments: sources and the record', () => {
  it('discards a picker copy whatever the outcome, and never a file outside the cache', async () => {
    const t = await attachmentSetup();
    const ready = t.source('a.pdf', PDF);
    const rejected = t.source('b.pdf', bytes('nope'));
    const failing = t.source('c.pdf', PDF);
    t.files.failSourceAfter(failing, 3);
    const outside = t.source('d.pdf', PDF, 'file:///documents/');
    for (const sourceUri of [ready, rejected, failing, outside]) {
      await t.attachments.attach({ recordId: t.medical.id, name: 'x.pdf', sourceUri });
    }
    expect([ready, rejected, failing].map((u) => t.files.sourceExists(u))).toEqual([
      false,
      false,
      false,
    ]);
    expect(t.files.sourceExists(outside)).toBe(true);
  });

  it('never changes the record or the timeline', async () => {
    const t = await attachmentSetup();
    const before = [
      await t.medicalRepo.get(t.medical.id),
      await t.timeline.list({ petId: t.pet.id }),
    ];
    await t.attach(t.medical.id, 'a.pdf', PDF);
    await t.attach(t.medical.id, 'b.pdf', bytes('nope'));
    t.files.failWritesAfter(5);
    await t.attach(t.medical.id, 'c.pdf', PDF);
    expect([
      await t.medicalRepo.get(t.medical.id),
      await t.timeline.list({ petId: t.pet.id }),
    ]).toEqual(before);
  });
});

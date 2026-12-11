import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentSetup, rejection } from '../testing/attachment-setup';
import { CHUNK_BYTES, JPEG, PDF, PNG, bytes, pdfOfSize } from '../testing/file-fixtures';
import { createAttachmentRepository } from './attachment-repository';
import { FILES_KEY_NAME } from './file-cipher';

const NOT_READY = "This file can't be opened until it has been checked.";
const UNREADABLE = "This file can't be opened on this phone.";

beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

/** The stored key of an attachment's file asset. */
async function storageKeyOf(t: Awaited<ReturnType<typeof attachmentSetup>>, id: string) {
  const row = await t.db.read((c) =>
    c.get<{ storage_key: string; file_asset_id: string }>(
      `SELECT f.storage_key, f.id AS file_asset_id FROM attachments a
       JOIN file_assets f ON f.id = a.file_asset_id WHERE a.id = ?`,
      [id],
    ),
  );
  return row!;
}

describe('attachments: open', () => {
  it('opens a Ready file as a decrypted copy, deleted on close', async () => {
    const t = await attachmentSetup();
    for (const [name, file, mimeType] of [
      ['Photo.jpg', JPEG, 'image/jpeg'],
      ['Scan.png', PNG, 'image/png'],
      ['Big.pdf', pdfOfSize(2 * CHUNK_BYTES + 3), 'application/pdf'],
    ] as const) {
      const attached = (await t.attach(t.medical.id, name, file))!;
      const opened = await t.attachments.open(attached.id);
      expect(opened).toMatchObject({ mimeType, name });
      expect(t.files.viewCopies().get(opened.uri)).toEqual(file);
      await opened.close();
      expect(t.files.viewCopies().has(opened.uri)).toBe(false);
    }
  });

  it("opens a voided record's and an archived pet's files", async () => {
    const t = await attachmentSetup();
    const onVaccine = (await t.attach(t.vaccine.id, 'Card.pdf', PDF))!;
    const onMedical = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    await t.vaccines.void({ id: t.vaccine.id, version: 1, reason: 'Wrong pet' });
    await t.pets.archive({ id: t.pet.id, version: 1 });
    for (const file of [onVaccine, onMedical]) {
      expect((await t.attachments.open(file.id)).mimeType).toBe('application/pdf');
    }
  });

  it('refuses a file that is not Ready', async () => {
    const t = await attachmentSetup();
    let whileAdding: Promise<unknown> | undefined;
    await t.attachments.attach(
      {
        recordId: t.medical.id,
        name: 'Lab.pdf',
        sourceUri: t.source('Lab.pdf', pdfOfSize(2 * CHUNK_BYTES)),
      },
      {
        onProgress: () => {
          whileAdding ??= t.attachments
            .listForRecord(t.medical.id)
            .then(([file]) => rejection(t.attachments.open(file!.id)));
        },
      },
    );
    const adding = (await whileAdding) as Awaited<ReturnType<typeof rejection>>;
    expect([adding.code, adding.message]).toEqual(['CONFLICT', NOT_READY]);

    const rejected = (await t.attach(t.medical.id, 'Bad.pdf', bytes('nope')))!;
    t.files.failWritesAfter(5);
    const failed = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    for (const file of [rejected, failed]) {
      const e = await rejection(t.attachments.open(file.id));
      expect([e.code, e.message]).toEqual(['CONFLICT', NOT_READY]);
    }
    expect(t.files.viewCopies().size).toBe(0);
  });

  it('refuses a file while it is being checked', async () => {
    const t = await attachmentSetup();
    let id: string | undefined;
    let whileChecking: Promise<unknown> | undefined;
    // Right after the CHECKING write commits, try to open the file before the pipeline goes on.
    const off = t.db.subscribe((tables) => {
      if (id && !whileChecking && tables.has('file_assets')) {
        whileChecking = rejection(t.attachments.open(id));
      }
    });
    const file = await t.attachments.attach(
      {
        recordId: t.medical.id,
        name: 'Lab.pdf',
        sourceUri: t.source('Lab.pdf', pdfOfSize(3 * CHUNK_BYTES)),
      },
      {
        onProgress: () => {
          void t.attachments.listForRecord(t.medical.id).then(([f]) => {
            id ??= f?.id;
          });
        },
      },
    );
    off();
    const e = (await whileChecking) as Awaited<ReturnType<typeof rejection>>;
    expect([
      e.code,
      e.message,
      (e.details as { current: { state: string } }).current.state,
    ]).toEqual(['CONFLICT', NOT_READY, 'CHECKING']);
    expect(file?.state).toBe('READY');
  });

  it('refuses unknown and removed files', async () => {
    const t = await attachmentSetup();
    const file = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    await t.attachments.remove({ id: file.id, version: 1 });
    for (const id of [file.id, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await rejection(t.attachments.open(id))).code).toBe('NOT_FOUND');
    }
  });

  it.each([
    [
      'a changed byte',
      (t: Awaited<ReturnType<typeof attachmentSetup>>, key: string) => {
        t.files.stored().get(key)![40]! ^= 1;
      },
    ],
    [
      'a missing file',
      (t: Awaited<ReturnType<typeof attachmentSetup>>, key: string) => {
        t.files.stored().delete(key);
      },
    ],
    [
      'a missing key',
      (t: Awaited<ReturnType<typeof attachmentSetup>>) => {
        t.files.keyStore().delete(FILES_KEY_NAME);
      },
    ],
  ])('reports %s as unreadable, leaving no copy', async (_, spoil) => {
    const t = await attachmentSetup();
    const file = (await t.attach(t.medical.id, 'Big.pdf', pdfOfSize(3 * CHUNK_BYTES)))!;
    spoil(t, (await storageKeyOf(t, file.id)).storage_key);
    const e = await rejection(t.attachments.open(file.id));
    expect([e.code, e.message]).toEqual(['FILE_UNREADABLE', UNREADABLE]);
    expect(t.files.viewCopies().size).toBe(0);
    // Opening never makes a new key: that would hide the loss of the old one.
    if (_ === 'a missing key') expect(t.files.keyStore().has(FILES_KEY_NAME)).toBe(false);
  });
});

describe('attachments: open when the platform fails', () => {
  it('reports a key store or file that throws as unreadable', async () => {
    const t = await attachmentSetup();
    const file = (await t.attach(t.medical.id, 'Lab.pdf', PDF))!;
    const { keys, openStored } = t.files;
    t.files.keys = {
      ...keys,
      get: async () => {
        throw new Error('/data/user/0/app/keystore invalidated');
      },
    };
    let e = await rejection(t.attachments.open(file.id));
    expect([e.code, e.message]).toEqual(['FILE_UNREADABLE', UNREADABLE]);
    t.files.keys = keys;
    t.files.openStored = async () => {
      throw new Error('/data/user/0/app/files/attachments/x.pcf: EACCES');
    };
    e = await rejection(t.attachments.open(file.id));
    expect([e.code, e.message]).toEqual(['FILE_UNREADABLE', UNREADABLE]);
    t.files.openStored = openStored;
  });

  it('opens a file that is an exact number of chunks', async () => {
    const t = await attachmentSetup();
    const bytes2 = pdfOfSize(2 * CHUNK_BYTES);
    const file = (await t.attach(t.medical.id, 'Two.pdf', bytes2))!;
    const opened = await t.attachments.open(file.id);
    expect(t.files.viewCopies().get(opened.uri)).toEqual(bytes2);
  });
});

describe('attachments: sweep', () => {
  const setStatus = (
    t: Awaited<ReturnType<typeof attachmentSetup>>,
    assetId: string,
    status: string,
  ) =>
    t.db.write(['file_assets'], (c) =>
      c.run('UPDATE file_assets SET scan_status = ? WHERE id = ?', [status, assetId]),
    );

  it('fails files left being added or checked, keeping a finished file', async () => {
    const t = await attachmentSetup();
    const a = (await t.attach(t.medical.id, 'a.pdf', PDF))!;
    const b = (await t.attach(t.medical.id, 'b.pdf', PDF))!;
    const aKey = await storageKeyOf(t, a.id);
    const bKey = await storageKeyOf(t, b.id);
    // A crash while adding a (a .part is left) and one after b's file was finished.
    await setStatus(t, aKey.file_asset_id, 'PENDING_UPLOAD');
    await setStatus(t, bKey.file_asset_id, 'SCANNING');
    t.files.stored().delete(aKey.storage_key);
    await (await t.files.createPart(aKey.storage_key)).write(Uint8Array.of(1, 2, 3));
    await t.files.writeViewCopy(
      'pdf',
      (async function* () {
        yield PDF;
      })(),
    );

    await t.attachments.sweep();

    expect((await t.attachments.listForRecord(t.medical.id)).map((f) => f.state)).toEqual([
      'FAILED',
      'FAILED',
    ]);
    expect(t.files.parts()).toEqual([]);
    expect(t.files.stored().has(bKey.storage_key)).toBe(true);
    expect(t.files.viewCopies().size).toBe(0);
    const logs = (await t.logs()).slice(-2);
    expect(logs.map((l) => [l.action, l.fields])).toEqual([
      ['file_asset.checked', '["scan_status"]'],
      ['file_asset.checked', '["scan_status"]'],
    ]);
  });

  it('removes files that failed more than 24 hours ago', async () => {
    const t = await attachmentSetup();
    t.files.failWritesAfter(5);
    const failed = (await t.attach(t.medical.id, 'a.pdf', PDF))!;
    t.files.failWritesAfter(null);
    const ready = (await t.attach(t.medical.id, 'b.pdf', PDF))!;
    const rejected = (await t.attach(t.medical.id, 'c.pdf', bytes('nope')))!;
    const at = (iso: string) =>
      createAttachmentRepository(t.db, { ...t.deps, now: () => new Date(iso) }, t.ownerId, t.files);

    await at('2026-11-25T07:59:00.000Z').sweep();
    expect(await t.attachments.listForRecord(t.medical.id)).toHaveLength(3);

    await at('2026-11-25T08:00:00.000Z').sweep();
    expect((await t.attachments.listForRecord(t.medical.id)).map((f) => f.id)).toEqual([
      ready.id,
      rejected.id,
    ]);
    expect((await t.logs()).at(-1)).toMatchObject({
      action: 'file_asset.abandoned',
      fields: '["removed_at"]',
      entity_version: failed.version,
    });
  });

  it('keeps finished files that have no row, and changes nothing the second time', async () => {
    const t = await attachmentSetup();
    await (await t.files.createPart('attachments/orphan.pcf')).write(PDF);
    await t.files.commitPart('attachments/orphan.pcf');
    t.files.failWritesAfter(5);
    await t.attach(t.medical.id, 'a.pdf', PDF);
    t.files.failWritesAfter(null);
    await t.attachments.sweep();
    const logs = (await t.logs()).length;
    await t.attachments.sweep();
    expect(await t.logs()).toHaveLength(logs);
    expect(t.files.stored().has('attachments/orphan.pcf')).toBe(true);
  });
});

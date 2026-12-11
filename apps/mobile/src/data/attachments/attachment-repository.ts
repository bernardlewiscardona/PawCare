import {
  ErrorCode,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_RECORD,
  createFileCheck,
  isRuleError,
  normalizeAttachmentName,
  type AttachmentMimeType,
  type FileRejectReason,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { DataError, conflict, notFound, validationFailed } from '../errors';
import { UUID } from '../paging';
import type { SqlConnection } from '../sql';
import type {
  AttachInput,
  AttachOptions,
  Attachment,
  AttachmentRecordKind,
  AttachmentState,
  OpenedAttachment,
  RemoveAttachmentInput,
  RetryAttachmentInput,
} from '../types';
import {
  parseAttachInput,
  parseRemoveAttachmentInput,
  parseRetryAttachmentInput,
} from './attachment-input';
import {
  CHUNK_BYTES,
  FILES_KEY_NAME,
  HEADER_BYTES,
  SEALED_CHUNK_BYTES,
  createDecryptor,
  createEncryptor,
} from './file-cipher';
import type { AttachmentFiles, ByteReader, ByteWriter } from './files';

export const LIMIT_MESSAGE = 'A record can hold up to 5 files. Remove one to add another.';
export const VOIDED_MESSAGE = "This record was voided. Files can't be added or changed.";
export const STALE_MESSAGE =
  'This file was changed elsewhere. Review the latest version and try again.';
export const RETRY_MESSAGE = "Only a file that couldn't be added can be tried again.";
const SOURCE_MESSAGE = "This file can't be read. Choose it again.";
export const NOT_READY_MESSAGE = "This file can't be opened until it has been checked.";
export const UNREADABLE_MESSAGE = "This file can't be opened on this phone.";
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
const EXTENSION: Record<AttachmentMimeType, 'jpg' | 'png' | 'pdf'> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'application/pdf': 'pdf',
};

const ATTACHABLE: readonly string[] = ['MEDICAL', 'VACCINE', 'PRESCRIPTION'];
/** How often (in chunks, ~1 MiB) taking a file in checks whether the owner removed it. */
const REMOVED_CHECK_EVERY = 16;
const KEY_PATTERN = /^[0-9a-f]{64}$/;

type ScanStatus = 'PENDING_UPLOAD' | 'SCANNING' | 'CLEAN' | 'REJECTED' | 'FAILED';
const STATE: Record<ScanStatus, AttachmentState> = {
  PENDING_UPLOAD: 'ADDING',
  SCANNING: 'CHECKING',
  CLEAN: 'READY',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
};

export interface AttachmentRepository {
  /**
   * Attaches a file to an ACTIVE medical, vaccine or prescription record of an active pet (MR-02).
   * Errors before anything is written: shape → `NOT_FOUND` (unknown, another owner's, an
   * appointment, an archived pet's record) → `CONFLICT` (voided record) → `name` →
   * `sourceUri` (unreadable) → `recordId` (already five files not removed). After that it never
   * throws: it resolves with the file in its final state (READY, REJECTED or FAILED), or `null` if
   * the owner removed it meanwhile. The source is discarded if it is a picker's copy in the cache.
   */
  attach(input: AttachInput, options?: AttachOptions): Promise<Attachment | null>;
  /**
   * Takes a FAILED file in again from `sourceUri` (the picker's copy was discarded after the last
   * attempt, so the screen gives it again), optionally under a new `name`; `version` + 1. Same
   * outcomes as `attach`. Errors: shape → `NOT_FOUND` (unknown, removed, archived pet) →
   * `CONFLICT` (voided record, stale `version`, a file not FAILED) → `name` → `sourceUri`.
   */
  retry(input: RetryAttachmentInput, options?: AttachOptions): Promise<Attachment | null>;
  /**
   * Removes a file in any state, voided records included (a wrong document can still be taken
   * off): it leaves `get`, `listForRecord` and `open` for good, and frees its place; its encrypted
   * bytes stay until account deletion (FN-02). Stale `version` → `CONFLICT` with
   * `details.current`; archived pet or unknown → `NOT_FOUND`; already removed → `null`, nothing
   * written.
   */
  remove(input: RemoveAttachmentInput): Promise<null>;
  /**
   * Decrypts a READY file to a copy in the app's cache for the in-app viewer; `close()` deletes it.
   * Voided records and archived pets included. Not READY → `CONFLICT`; removed or unknown →
   * `NOT_FOUND`; its bytes or key missing, or failing to decrypt → `FILE_UNREADABLE`.
   */
  open(id: string): Promise<OpenedAttachment>;
  /**
   * Cleans up after interruptions; run once when the data opens, before anything is attached.
   * Files left ADDING or CHECKING become FAILED; FAILED files unchanged for 24 hours are removed
   * (abandoned); every `.part` and view copy is deleted. A finished stored file is never deleted.
   */
  sweep(): Promise<void>;
  /** A file not removed; voided records and archived pets included. Otherwise `NOT_FOUND`. */
  get(id: string): Promise<Attachment>;
  /** A record's files not removed, oldest first; `[]` for an unknown or another owner's record. */
  listForRecord(recordId: string): Promise<Attachment[]>;
}

interface Row {
  id: string;
  record_id: string;
  record_kind: AttachmentRecordKind;
  file_asset_id: string;
  created_at: string;
  original_name: string;
  mime_type: AttachmentMimeType | null;
  size_bytes: number;
  scan_status: ScanStatus;
  reject_reason: FileRejectReason | null;
  version: number;
  removed_at: string | null;
  storage_key: string;
  record_status: 'ACTIVE' | 'VOIDED';
  pet_archived_at: string | null;
}

const SELECT_ROW = `
  SELECT a.id, a.record_id, a.record_kind, a.file_asset_id, a.created_at,
    f.original_name, f.mime_type, f.size_bytes, f.scan_status, f.reject_reason, f.version,
    f.removed_at, f.storage_key, r.status AS record_status, p.archived_at AS pet_archived_at
  FROM attachments a
  JOIN file_assets f ON f.owner_id = a.owner_id AND f.id = a.file_asset_id
  JOIN care_records r ON r.owner_id = a.owner_id AND r.id = a.record_id
  JOIN pets p ON p.owner_id = r.owner_id AND p.id = r.pet_id
  WHERE a.owner_id = ?`;

function toAttachment(row: Row): Attachment {
  return {
    id: row.id,
    recordId: row.record_id,
    recordKind: row.record_kind,
    name: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    state: STATE[row.scan_status],
    rejectReason: row.reject_reason,
    createdAt: row.created_at,
    version: row.version,
  };
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Only the class name: never a message, a path, a name or a value. */
function logFailure(step: string, error: unknown): void {
  console.warn(
    `[data] attachment ${step} failed:`,
    error instanceof Error ? error.name : 'unknown',
  );
}

const yieldToScreen = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Reads up to `size` bytes, across short reads; shorter only at the end of the source. */
async function readChunk(source: ByteReader, size = CHUNK_BYTES): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  while (length < size) {
    const part = await source.read(size - length);
    if (part.length === 0) break;
    parts.push(part);
    length += part.length;
  }
  if (parts.length === 1) return parts[0]!;
  const chunk = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    chunk.set(part, at);
    at += part.length;
  }
  return chunk;
}

/** The owner's record a file can be added to, or throws `NOT_FOUND` / `CONFLICT`. */
async function readAttachableRecord(
  c: SqlConnection,
  ownerId: string,
  recordId: string,
): Promise<{ kind: AttachmentRecordKind }> {
  if (!UUID.test(recordId)) throw notFound();
  const row = await c.get<{ kind: string; status: 'ACTIVE' | 'VOIDED' }>(
    `SELECT r.kind, r.status FROM care_records r
     JOIN pets p ON p.owner_id = r.owner_id AND p.id = r.pet_id
     WHERE r.owner_id = ? AND r.id = ? AND p.archived_at IS NULL`,
    [ownerId, recordId],
  );
  if (!row || !ATTACHABLE.includes(row.kind)) throw notFound();
  if (row.status === 'VOIDED') throw conflict(VOIDED_MESSAGE, null);
  return { kind: row.kind as AttachmentRecordKind };
}

function unreadable(): DataError {
  return new DataError(ErrorCode.FILE_UNREADABLE, UNREADABLE_MESSAGE);
}

/** The owner's file whose record can still change, or throws `NOT_FOUND` / `CONFLICT`. */
function checkChangeable(row: Row | undefined, version: number): Row {
  if (!row || row.removed_at !== null || row.pet_archived_at !== null) throw notFound();
  if (row.record_status === 'VOIDED') throw conflict(VOIDED_MESSAGE, toAttachment(row));
  return checkVersion(row, version);
}

/** Removal is allowed on a voided record, so a wrong document can still be taken off it. */
function checkRemovable(row: Row | undefined, version: number): Row {
  if (!row || row.removed_at !== null || row.pet_archived_at !== null) throw notFound();
  return checkVersion(row, version);
}

function checkVersion(row: Row, version: number): Row {
  if (row.version !== version) throw conflict(STALE_MESSAGE, toAttachment(row));
  return row;
}

interface Job {
  attachmentId: string;
  assetId: string;
  storageKey: string;
  version: number;
  size: number;
  sourceUri: string;
}

export function createAttachmentRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
  files: AttachmentFiles,
): AttachmentRepository {
  const TABLES = ['file_assets', 'attachments', 'change_log'] as const;

  async function readRow(id: string): Promise<Row | undefined> {
    if (!UUID.test(id)) return undefined;
    return db.read((c) => c.get<Row>(`${SELECT_ROW} AND a.id = ?`, [ownerId, id]));
  }

  // One lookup or creation of the files key at a time: two first attaches started together would
  // otherwise each make a key, and the file sealed with the overwritten one could never be opened.
  let keyInFlight: Promise<Uint8Array> | undefined;

  function filesKey(): Promise<Uint8Array> {
    keyInFlight ??= (async () => {
      let hex = await files.keys.get(FILES_KEY_NAME);
      if (hex === null) {
        hex = toHex(files.randomBytes(32));
        await files.keys.set(FILES_KEY_NAME, hex);
      }
      if (!KEY_PATTERN.test(hex)) throw new Error('Malformed files key');
      return hexToBytes(hex);
    })().catch((error: unknown) => {
      keyInFlight = undefined;
      throw error;
    });
    return keyInFlight;
  }

  /**
   * Moves a file the pipeline is taking in to `status`, if the owner hasn't removed (or retried)
   * it meanwhile. Pipeline changes keep `version`: only the owner's actions change it.
   */
  async function setState(
    job: Job,
    status: Exclude<ScanStatus, 'PENDING_UPLOAD'>,
    extra: { mimeType?: AttachmentMimeType; rejectReason?: FileRejectReason } = {},
  ): Promise<boolean> {
    const at = deps.now().toISOString();
    return db.write(['file_assets', 'change_log'], async (c) => {
      const { changes } = await c.run(
        `UPDATE file_assets
         SET scan_status = ?, mime_type = COALESCE(?, mime_type), reject_reason = ?, updated_at = ?
         WHERE owner_id = ? AND id = ? AND version = ? AND removed_at IS NULL
           AND scan_status IN ('PENDING_UPLOAD', 'SCANNING')`,
        [
          status,
          extra.mimeType ?? null,
          extra.rejectReason ?? null,
          at,
          ownerId,
          job.assetId,
          job.version,
        ],
      );
      if (changes === 0) return false;
      const fields = ['scan_status'];
      if (extra.mimeType) fields.push('mime_type');
      if (extra.rejectReason) fields.push('reject_reason');
      await recordChange(c, deps, {
        ownerId,
        entityType: 'file_asset',
        entityId: job.assetId,
        entityVersion: job.version,
        action: 'file_asset.checked',
        fields,
      });
      return true;
    });
  }

  async function stillWanted(job: Job): Promise<boolean> {
    const row = await db.read((c) =>
      c.get<{ removed_at: string | null; version: number }>(
        'SELECT removed_at, version FROM file_assets WHERE owner_id = ? AND id = ?',
        [ownerId, job.assetId],
      ),
    );
    return row !== undefined && row.removed_at === null && row.version === job.version;
  }

  /** The file as the owner now sees it, or `null` if it was removed or retried meanwhile. */
  async function current(job: Job): Promise<Attachment | null> {
    const row = await readRow(job.attachmentId);
    return row && row.removed_at === null && row.version === job.version ? toAttachment(row) : null;
  }

  /** A file rejected for its size is never read: discard the picker's copy and return it. */
  async function finishRejectedForSize(job: Job): Promise<Attachment | null> {
    await files.discardSource(job.sourceUri).catch(() => undefined);
    return current(job);
  }

  /** Reads, checks and encrypts the source; every outcome after this point is a state. */
  async function takeIn(job: Job, options: AttachOptions): Promise<Attachment | null> {
    let source: ByteReader | undefined;
    let part: ByteWriter | undefined;
    let wanted = true;
    try {
      const key = await filesKey();
      source = await files.openSource(job.sourceUri);
      part = await files.createPart(job.storageKey);
      const check = createFileCheck();
      const encryptor = createEncryptor(key, job.assetId, files.randomBytes);
      await part.write(encryptor.header);
      let current = await readChunk(source);
      let done = 0;
      for (let index = 1; ; index++) {
        const next = current.length === CHUNK_BYTES ? await readChunk(source) : new Uint8Array();
        const last = next.length === 0;
        check.push(current);
        await part.write(encryptor.seal(current, last));
        done += current.length;
        if (done > job.size) throw new Error('Source changed');
        options.onProgress?.(done / job.size);
        if (last) break;
        if (index % REMOVED_CHECK_EVERY === 0 && !(await stillWanted(job))) {
          wanted = false;
          break;
        }
        await yieldToScreen();
        current = next;
      }
      await source.close();
      source = undefined;
      await part.close();
      part = undefined;
      if (!wanted) {
        await files.deletePart(job.storageKey);
        return null;
      }
      if (done !== job.size) throw new Error('Source changed');
      if (!(await setState(job, 'SCANNING'))) {
        await files.deletePart(job.storageKey);
        return null;
      }
      const result = check.finish();
      // Removed while being checked: the finished file is never kept.
      if (!(await stillWanted(job))) {
        await files.deletePart(job.storageKey);
        return null;
      }
      if (result.ok) {
        await files.commitPart(job.storageKey);
        await setState(job, 'CLEAN', { mimeType: result.mimeType });
      } else {
        await files.deletePart(job.storageKey);
        await setState(job, 'REJECTED', { rejectReason: result.reason });
      }
    } catch (error) {
      logFailure('take-in', error);
      await source?.close().catch(() => undefined);
      await part?.close().catch(() => undefined);
      await files.deletePart(job.storageKey).catch(() => undefined);
      await setState(job, 'FAILED').catch((e: unknown) => logFailure('fail-state', e));
    } finally {
      await files.discardSource(job.sourceUri).catch(() => undefined);
    }
    const row = await readRow(job.attachmentId);
    return row && row.removed_at === null && row.version === job.version ? toAttachment(row) : null;
  }

  return {
    async attach(raw, options = {}) {
      const input = parseAttachInput(raw);
      await db.read((c) => readAttachableRecord(c, ownerId, input.recordId));
      const name = normalizeAttachmentName(input.name);
      if (isRuleError(name)) throw validationFailed({ name: [name.error] });
      let size: number;
      try {
        size = await files.sourceSize(input.sourceUri);
      } catch {
        throw validationFailed({ sourceUri: [SOURCE_MESSAGE] });
      }
      const sizeRejected = size <= 0 || size > MAX_ATTACHMENT_BYTES;
      const at = deps.now().toISOString();
      const assetId = deps.newId();
      const attachmentId = deps.newId();
      const storageKey = `attachments/${assetId}.pcf`;

      await db.write(TABLES, async (c) => {
        const record = await readAttachableRecord(c, ownerId, input.recordId);
        const count = await c.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM attachments a
           JOIN file_assets f ON f.owner_id = a.owner_id AND f.id = a.file_asset_id
           WHERE a.owner_id = ? AND a.record_id = ? AND f.removed_at IS NULL`,
          [ownerId, input.recordId],
        );
        if (count!.n >= MAX_ATTACHMENTS_PER_RECORD) {
          throw validationFailed({ recordId: [LIMIT_MESSAGE] });
        }
        await c.run(
          `INSERT INTO file_assets (id, owner_id, storage_key, original_name, size_bytes, purpose,
             scan_status, reject_reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'ATTACHMENT', ?, ?, ?, ?)`,
          [
            assetId,
            ownerId,
            storageKey,
            name,
            Math.max(size, 0),
            sizeRejected ? 'REJECTED' : 'PENDING_UPLOAD',
            sizeRejected ? 'SIZE' : null,
            at,
            at,
          ],
        );
        await c.run(
          `INSERT INTO attachments (id, owner_id, record_id, record_kind, file_asset_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [attachmentId, ownerId, input.recordId, record.kind, assetId, at],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'file_asset',
          entityId: assetId,
          entityVersion: 1,
          action: 'file_asset.created',
          fields: [
            'storage_key',
            'original_name',
            'mime_type',
            'size_bytes',
            'purpose',
            'scan_status',
            ...(sizeRejected ? ['reject_reason'] : []),
          ],
        });
        await recordChange(c, deps, {
          ownerId,
          entityType: 'attachment',
          entityId: attachmentId,
          entityVersion: 1,
          action: 'attachment.created',
          fields: ['record_id', 'record_kind', 'file_asset_id'],
        });
      });

      const job = {
        attachmentId,
        assetId,
        storageKey,
        version: 1,
        size,
        sourceUri: input.sourceUri,
      };
      if (sizeRejected) return finishRejectedForSize(job);
      return takeIn(job, options);
    },

    async retry(raw, options = {}) {
      const input = parseRetryAttachmentInput(raw);
      const checkRetry = (row: Row | undefined) => {
        const current = checkChangeable(row, input.version);
        if (current.scan_status !== 'FAILED') throw conflict(RETRY_MESSAGE, toAttachment(current));
        return current;
      };
      checkRetry(await readRow(input.id));
      let name: string | undefined;
      if (input.name !== undefined) {
        const normalized = normalizeAttachmentName(input.name);
        if (isRuleError(normalized)) throw validationFailed({ name: [normalized.error] });
        name = normalized;
      }
      let size: number;
      try {
        size = await files.sourceSize(input.sourceUri);
      } catch {
        throw validationFailed({ sourceUri: [SOURCE_MESSAGE] });
      }
      const sizeRejected = size <= 0 || size > MAX_ATTACHMENT_BYTES;
      const at = deps.now().toISOString();
      const version = input.version + 1;
      const row = await db.write(['file_assets', 'change_log'], async (c) => {
        const current = checkRetry(
          await c.get<Row>(`${SELECT_ROW} AND a.id = ?`, [ownerId, input.id]),
        );
        await c.run(
          `UPDATE file_assets
           SET scan_status = ?, reject_reason = ?, mime_type = NULL, size_bytes = ?,
             original_name = COALESCE(?, original_name), version = ?, updated_at = ?
           WHERE owner_id = ? AND id = ?`,
          [
            sizeRejected ? 'REJECTED' : 'PENDING_UPLOAD',
            sizeRejected ? 'SIZE' : null,
            Math.max(size, 0),
            name ?? null,
            version,
            at,
            ownerId,
            current.file_asset_id,
          ],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'file_asset',
          entityId: current.file_asset_id,
          entityVersion: version,
          action: 'file_asset.retried',
          // Every column the update sets, so the change log can serve as the outbox (AUTH-01).
          fields: [
            'scan_status',
            'reject_reason',
            'mime_type',
            'size_bytes',
            ...(name !== undefined ? ['original_name'] : []),
            'version',
          ],
        });
        return current;
      });
      const job: Job = {
        attachmentId: row.id,
        assetId: row.file_asset_id,
        storageKey: row.storage_key,
        version,
        size,
        sourceUri: input.sourceUri,
      };
      if (sizeRejected) return finishRejectedForSize(job);
      return takeIn(job, options);
    },

    async remove(raw) {
      const { id, version } = parseRemoveAttachmentInput(raw);
      if (!UUID.test(id)) throw notFound();
      const at = deps.now().toISOString();
      return db.write(['file_assets', 'change_log'], async (c) => {
        const row = await c.get<Row>(`${SELECT_ROW} AND a.id = ?`, [ownerId, id]);
        if (row?.removed_at) return null;
        checkRemovable(row, version);
        await c.run(
          `UPDATE file_assets SET removed_at = ?, version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ?`,
          [at, at, ownerId, row!.file_asset_id],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'file_asset',
          entityId: row!.file_asset_id,
          entityVersion: version + 1,
          action: 'file_asset.removed',
          fields: ['removed_at', 'version'],
        });
        return null;
      });
    },

    async open(id) {
      const row = await readRow(id);
      if (!row || row.removed_at !== null) throw notFound();
      if (row.scan_status !== 'CLEAN' || row.mime_type === null) {
        throw conflict(NOT_READY_MESSAGE, toAttachment(row));
      }
      // Never creates a key: a new one couldn't open anything stored. A platform error (the
      // keystore invalidated, a file it can't read) is unreadable too, and its message, which can
      // hold a path, never reaches the screen or the log.
      let hex: string | null;
      let stored: ByteReader | null;
      try {
        hex = await files.keys.get(FILES_KEY_NAME);
        stored =
          hex !== null && KEY_PATTERN.test(hex) ? await files.openStored(row.storage_key) : null;
      } catch (error) {
        logFailure('open', error);
        throw unreadable();
      }
      if (hex === null || !stored) throw unreadable();
      const key = hexToBytes(hex);
      async function* decrypted(source: ByteReader): AsyncGenerator<Uint8Array> {
        const header = await readChunk(source, HEADER_BYTES);
        const decryptor = createDecryptor(key, row!.file_asset_id, header);
        let current = await readChunk(source, SEALED_CHUNK_BYTES);
        for (;;) {
          const next =
            current.length === SEALED_CHUNK_BYTES
              ? await readChunk(source, SEALED_CHUNK_BYTES)
              : new Uint8Array();
          const last = next.length === 0;
          yield decryptor.open(current, last);
          if (last) return;
          await yieldToScreen();
          current = next;
        }
      }
      let uri: string;
      try {
        uri = await files.writeViewCopy(EXTENSION[row.mime_type], decrypted(stored));
      } catch (error) {
        logFailure('open', error);
        throw unreadable();
      } finally {
        await stored.close().catch(() => undefined);
      }
      return {
        uri,
        mimeType: row.mime_type,
        name: row.original_name,
        close: () => files.deleteViewCopy(uri),
      };
    },

    async sweep() {
      const now = deps.now();
      const at = now.toISOString();
      const cutoff = new Date(now.getTime() - ABANDONED_AFTER_MS).toISOString();
      await db.write(['file_assets', 'change_log'], async (c) => {
        const stuck = await c.all<{ id: string; version: number }>(
          `SELECT id, version FROM file_assets WHERE owner_id = ? AND removed_at IS NULL
             AND scan_status IN ('PENDING_UPLOAD', 'SCANNING') ORDER BY id`,
          [ownerId],
        );
        for (const asset of stuck) {
          await c.run(
            `UPDATE file_assets SET scan_status = 'FAILED', updated_at = ?
             WHERE owner_id = ? AND id = ?`,
            [at, ownerId, asset.id],
          );
          await recordChange(c, deps, {
            ownerId,
            entityType: 'file_asset',
            entityId: asset.id,
            entityVersion: asset.version,
            action: 'file_asset.checked',
            fields: ['scan_status'],
          });
        }
        const abandoned = await c.all<{ id: string; version: number }>(
          `SELECT id, version FROM file_assets WHERE owner_id = ? AND removed_at IS NULL
             AND scan_status = 'FAILED' AND updated_at <= ? ORDER BY id`,
          [ownerId, cutoff],
        );
        for (const asset of abandoned) {
          await c.run(
            'UPDATE file_assets SET removed_at = ?, updated_at = ? WHERE owner_id = ? AND id = ?',
            [at, at, ownerId, asset.id],
          );
          await recordChange(c, deps, {
            ownerId,
            entityType: 'file_asset',
            entityId: asset.id,
            entityVersion: asset.version,
            action: 'file_asset.abandoned',
            fields: ['removed_at'],
          });
        }
      });
      for (const key of await files.listParts()) await files.deletePart(key);
      await files.clearViewCopies();
    },

    async get(id) {
      const row = await readRow(id);
      if (!row || row.removed_at !== null) throw notFound();
      return toAttachment(row);
    },

    async listForRecord(recordId) {
      if (!UUID.test(recordId)) return [];
      const rows = await db.read((c) =>
        c.all<Row>(
          `${SELECT_ROW} AND a.record_id = ? AND f.removed_at IS NULL ORDER BY a.created_at, a.id`,
          [ownerId, recordId],
        ),
      );
      return rows.map(toAttachment);
    },
  };
}

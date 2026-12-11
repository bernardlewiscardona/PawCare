# MR-02 Attach Medical Documents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners attach a JPEG, PNG or PDF (≤10 MB, ≤5 per record) to a medical, vaccine or
prescription record; the phone checks its bytes, stores it encrypted, shows its state, opens it for
the in-app viewer, and hides it for good on removal.

**Architecture:** Shared byte and name rules in `@pawcare/core` (`file-rules.ts`). In
`apps/mobile/src/data/attachments/`: a chunked XChaCha20-Poly1305 file format (`file-cipher.ts`),
a platform interface `AttachmentFiles` with an in-memory fake for tests and an Expo implementation,
and `AttachmentRepository` (attach pipeline, retry, remove, list, open, sweep). Migration 0014 adds
`file_assets` and `attachments` and rebuilds `change_log`.

**Tech Stack:** TypeScript, SQLite (SQLCipher on device, `node:sqlite` in tests), Vitest,
`@noble/ciphers` 2.x, `expo-file-system` 58, `expo-secure-store`, `@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-11-mr-02-attach-documents-design.md` (approved 11 Dec
2026). Story: `docs/spec/epics/MR.md` MR-02. Decisions: `docs/decisions.md`, 11 Dec 2026.

## Global Constraints

- Run from the repo root. Mobile tests: `pnpm --filter mobile exec vitest run <path>`. Core tests:
  `pnpm --filter @pawcare/core exec vitest run <path>`. After editing core, run
  `pnpm --filter @pawcare/core build` before mobile tests or typecheck see it.
- Add packages with `pnpm --filter mobile exec expo install <pkg>`, never `pnpm add`.
- Commits: `MR-02: <imperative summary>`, repo git identity, **no Claude attribution or trailers**.
- Don't change `apps/api` (parked). Adding to core's `ErrorCode` is allowed; never rename a code.
- Every write reads the clock once (`deps.now()`); every mutation writes `change_log` in the same
  transaction, field names only. Never log or store in `change_log` a file name, URI or path.
  Console output carries only an error's class name.
- Inaccessible (malformed, unknown, another owner's, removed) → `NOT_FOUND`, nothing written.
- Limits: `MAX_ATTACHMENT_BYTES = 10_485_760`, `MAX_ATTACHMENTS_PER_RECORD = 5`, name trimmed
  1–255 characters with no `/`, `\` or control characters (U+0000–U+001F, U+007F).
- Types allowed: `image/jpeg`, `image/png`, `application/pdf`. HEIC is not allowed.
- Exact copy:
  - Limit (field `recordId`): `A record can hold up to 5 files. Remove one to add another.`
  - Name (field `name`): `Enter a file name of 1 to 255 characters, without slashes.`
  - Voided record: `This record was voided. Files can't be added or changed.`
  - Stale: `This file was changed elsewhere. Review the latest version and try again.`
  - Retry of a file not Failed: `Only a file that couldn't be added can be tried again.`
  - Open of a file not Ready: `This file can't be opened until it has been checked.`
  - Unreadable: `This file can't be opened on this phone.`
- Public states: `ADDING` (=`PENDING_UPLOAD`), `CHECKING` (=`SCANNING`), `READY` (=`CLEAN`),
  `REJECTED`, `FAILED`. Reject reasons: `TYPE`, `SIZE`, `DAMAGED`.
- Change-log actions: entity `file_asset`: `file_asset.created` fields
  `["storage_key","original_name","mime_type","size_bytes","purpose","scan_status"]`,
  `file_asset.checked` fields `["scan_status"]` plus `"mime_type"` / `"reject_reason"` when set,
  `file_asset.retried` `["scan_status","version"]`, `file_asset.removed` `["removed_at","version"]`,
  `file_asset.abandoned` `["removed_at"]` (sweep). Entity `attachment`: `attachment.created`
  `["record_id","record_kind","file_asset_id"]`.
- `version` changes only on attach (1), retry (+1) and remove (+1); pipeline state changes don't.
- Test clock: `NOW = 2026-12-11T02:00:00.000Z`.

## Review Focus

1. Removing a file while its pipeline is between chunks: the pipeline's next state write matches no
   row, so it deletes the `.part`, never sets READY, and `attach` resolves `null`. (Task 5)
2. Two `attach` calls started together on a record with four files: exactly one gets a row, the
   other gets the limit error. (Task 4)
3. A marker split across a chunk boundary (`%%E` | `OF`, `FF` | `D9`, `IE` | `ND`) is still found.
   (Task 1)
4. A crash after `.part` is renamed but before the CLEAN write: on reopen, `sweep` marks the row
   FAILED and leaves the finished `.pcf` in place (never deletes a finished file). (Task 6)
5. A source inside the cache is discarded after REJECTED and FAILED outcomes too, and a source
   outside the cache is never deleted. (Task 5)

---

### Task 1: Core file rules

**Files:**
- Create: `packages/core/src/file-rules.ts`, `packages/core/src/file-rules.spec.ts`
- Modify: `packages/core/src/errors.ts` (add `FILE_UNREADABLE`), `packages/core/src/index.ts`

**Interfaces:**
- Produces:
  - `MAX_ATTACHMENT_BYTES: number`, `MAX_ATTACHMENTS_PER_RECORD: number`
  - `type AttachmentMimeType = 'image/jpeg' | 'image/png' | 'application/pdf'`
  - `type FileRejectReason = 'TYPE' | 'SIZE' | 'DAMAGED'`
  - `normalizeAttachmentName(name: unknown): string | RuleError`
  - `createFileCheck(): { push(chunk: Uint8Array): void; finish(): { ok: true; mimeType: AttachmentMimeType } | { ok: false; reason: 'TYPE' | 'DAMAGED' } }`
  - `ErrorCode.FILE_UNREADABLE`

- [ ] **Step 1: Write the failing specs** in `file-rules.spec.ts`, with byte fixtures built in the
  spec (a minimal valid JPEG `FF D8 FF E0 … FF D9`, PNG signature + IHDR chunk + IEND chunk, PDF
  `%PDF-1.7\n…\n%%EOF\n`):
  - each valid fixture → `{ ok: true, mimeType }`, fed whole and fed one byte at a time;
  - JPEG followed by `00 00 00` → ok; JPEG missing `FF D9` → `DAMAGED`;
  - PNG without IEND, PNG whose first chunk isn't IHDR → `DAMAGED`;
  - `%PDF-2.0` → ok; PDF with `%%EOF` more than 1,024 bytes before the end → `DAMAGED`; PDF without
    `%%EOF` → `DAMAGED`;
  - `MZ…`, `\x7FELF…`, `<html>`, `<svg`, `PK\x03\x04`, a HEIC `ftypheic` box, empty input → `TYPE`;
  - split markers: PDF fed as `…%%E` + `OF\n`, JPEG as `…FF` + `D9`, PNG IEND type split `IE`+`ND`;
  - name: `' Lab.pdf '` → `'Lab.pdf'`; `''`, `'   '`, 256 chars, `'a/b'`, `'a\\b'`, `'a\u0007'`,
    non-string → `RuleError` with the exact name copy; 255 chars → ok.
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core exec vitest run src/file-rules.spec.ts` — FAIL
  (module missing).
- [ ] **Step 3: Implement** `file-rules.ts`. The checker keeps the first 16 bytes and a rolling tail
  of the last 1,024 bytes, plus for PNG a small parser state that walks chunk headers
  (length + type) across chunks to find IHDR first and IEND. JPEG end: strip trailing `00` bytes
  from the tail, then require it ends `FF D9`. Export from `index.ts`; add `FILE_UNREADABLE` with a
  doc comment ("a Ready file's bytes or key are missing or fail to decrypt (MR-02)").
- [ ] **Step 4: Run** the spec — PASS; then `pnpm --filter @pawcare/core build`.
- [ ] **Step 5: Commit** `MR-02: Add the file signature and structure check to core`.

### Task 2: Encrypted file format

**Files:**
- Create: `apps/mobile/src/data/attachments/file-cipher.ts`, `file-cipher.test.ts`
- Modify: `apps/mobile/package.json` (via `expo install @noble/ciphers`)

**Interfaces:**
- Produces:
  - `FILES_KEY_NAME = 'pawcare-files-key'`, `CHUNK_BYTES = 65_536`
  - `createEncryptor(key: Uint8Array, assetId: string, randomBytes: (n: number) => Uint8Array): { header: Uint8Array; seal(chunk: Uint8Array, last: boolean): Uint8Array }`
  - `createDecryptor(key: Uint8Array, assetId: string, header: Uint8Array): { open(sealed: Uint8Array, last: boolean): Uint8Array }` — throws `FileCipherError` on any failure
  - `HEADER_BYTES = 21` (`PCF1` + 1 version byte `0x01` + 16-byte nonce prefix); `SEALED_CHUNK_BYTES = CHUNK_BYTES + 16`
  - `class FileCipherError extends Error`

- [ ] **Step 1: Install** `pnpm --filter mobile exec expo install @noble/ciphers`; import as
  `import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'`.
- [ ] **Step 2: Write the failing tests**: round trip for 0, 1, 65,536, 65,537 and 200,000 bytes
  (chunk the plaintext at `CHUNK_BYTES`, last flag on the final chunk; an empty file is one empty
  last chunk); the sealed output doesn't contain any 32-byte window of the plaintext; flipping one
  byte, swapping two chunks, dropping the last chunk (opening the previous one with `last: true`),
  a wrong key, and a different `assetId` each throw `FileCipherError`; a header that isn't `PCF1`/v1
  throws.
- [ ] **Step 3: Run** `pnpm --filter mobile exec vitest run src/data/attachments/file-cipher.test.ts`
  — FAIL.
- [ ] **Step 4: Implement.** Nonce (24 bytes) = prefix (16) ‖ chunk counter as 7 bytes big-endian ‖
  `0x01` if last else `0x00`. Associated data = UTF-8 of `assetId`. The counter lives in the
  encryptor/decryptor closure; `seal`/`open` after a `last` chunk throws.
- [ ] **Step 5: Run** — PASS. **Commit** `MR-02: Encrypt attachment files in sealed chunks`.

### Task 3: Migration 0014

**Files:**
- Create: `apps/mobile/src/data/migrations/0014-attachments.ts`, `schema-0014.test.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts`, `apps/mobile/src/data/database.ts`
  (`TableName` += `'file_assets' | 'attachments'`), `apps/mobile/src/data/change-log.ts`
  (`entityType` += `'file_asset' | 'attachment'`)

**Interfaces:**
- Produces tables exactly as the design's Schema section, with these CHECKs:
  - `mime_type IS NULL OR mime_type IN ('image/jpeg','image/png','application/pdf')`
  - `scan_status <> 'CLEAN' OR mime_type IS NOT NULL` (the row is inserted before the bytes are
    read, so NULL is allowed in every state but CLEAN)
  - `size_bytes BETWEEN 1 AND 10485760 OR (scan_status = 'REJECTED' AND reject_reason = 'SIZE' AND size_bytes >= 0)`
  - `(scan_status = 'REJECTED') = (reject_reason IS NOT NULL)`,
    `reject_reason IS NULL OR reject_reason IN ('TYPE','SIZE','DAMAGED')`
  - `purpose IN (...)`, `purpose = 'ATTACHMENT' OR mime_type IN ('image/jpeg','image/png')`
  - `length(trim(original_name)) BETWEEN 1 AND 255`, `length(storage_key) BETWEEN 1 AND 512`,
    `storage_key` UNIQUE, `version >= 1`, `length(id) = 36`
  - `attachments.record_kind IN ('MEDICAL','VACCINE','PRESCRIPTION')`, composite FKs as designed,
    `UNIQUE (owner_id, file_asset_id)`, index `(owner_id, record_id)`
  - `change_log` rebuilt as `change_log_v7` (copy 0011's pattern and triggers) with the two new
    entity types.

- [ ] **Step 1: Write the failing schema tests** (pattern of `schema-0013.test.ts`): a valid
  PENDING row (NULL mime) and a valid CLEAN row insert; CLEAN with NULL mime fails; size 0 and
  10,485,761 fail unless REJECTED/SIZE; REJECTED without reason and reason without REJECTED fail;
  `PET_PHOTO` with PDF fails; an `attachments` row pointing at an APPOINTMENT record fails; a row
  whose record or asset belongs to another owner fails (composite FK); a second attachment for the
  same asset fails; `change_log` accepts `file_asset`/`attachment`, still refuses UPDATE/DELETE, and
  rows written before the upgrade survive a 0013 → 0014 upgrade.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/migrations` — FAIL.
- [ ] **Step 3: Implement** the migration and register it; extend the two unions.
- [ ] **Step 4: Run** — PASS (the existing `schema.test.ts` latest-version checks included).
- [ ] **Step 5: Commit** `MR-02: Add file assets and attachments to the phone schema`.

### Task 4: Attach (happy path), list, get, remove

**Files:**
- Create: `apps/mobile/src/data/attachments/files.ts` (interface),
  `apps/mobile/src/data/testing/memory-files.ts` (fake),
  `apps/mobile/src/data/attachments/attachment-repository.ts`, `attachment-input.ts`,
  `attachment-attach.test.ts`, `attachment-remove.test.ts`
- Modify: `apps/mobile/src/data/types.ts` (`Attachment`, `AttachmentState`, `AttachInput`,
  `RetryAttachmentInput`, `RemoveAttachmentInput`, `OpenedAttachment`),
  `apps/mobile/src/data/testing/test-data.ts` (returns `attachments` and `files`)

**Interfaces:**
- Consumes: Task 1 rules, Task 2 cipher, Task 3 tables.
- Produces:
  ```ts
  interface AttachmentFiles {
    sourceSize(uri: string): Promise<number>;
    openSource(uri: string): Promise<{ read(n: number): Promise<Uint8Array>; close(): Promise<void> }>;
    discardSource(uri: string): Promise<void>;            // only inside the cache; never throws
    createPart(key: string): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<void> }>;
    commitPart(key: string): Promise<void>;               // <key>.part → <key>
    deletePart(key: string): Promise<void>;               // .part only; missing is fine
    listParts(): Promise<string[]>;
    openStored(key: string): Promise<{ read(n: number): Promise<Uint8Array>; close(): Promise<void> } | null>;
    writeViewCopy(ext: 'jpg' | 'png' | 'pdf', chunks: AsyncIterable<Uint8Array>): Promise<string>;
    deleteViewCopy(uri: string): Promise<void>;
    clearViewCopies(): Promise<void>;
    keys: { get(name: string): Promise<string | null>; set(name: string, value: string): Promise<void> };
    randomBytes(n: number): Uint8Array;
  }
  type AttachmentState = 'ADDING' | 'CHECKING' | 'READY' | 'REJECTED' | 'FAILED';
  interface Attachment { id; recordId; recordKind; name; mimeType: AttachmentMimeType | null;
    sizeBytes; state; rejectReason: FileRejectReason | null; createdAt; version }
  interface AttachInput { recordId: string; sourceUri: string; name: string }
  interface AttachmentRepository {
    attach(input: AttachInput, options?: { onProgress?(fraction: number): void }): Promise<Attachment | null>;
    retry(input: { id: string; version: number; sourceUri: string; name?: string }, options?: { onProgress?(fraction: number): void }): Promise<Attachment | null>;
    remove(input: { id: string; version: number }): Promise<null>;
    get(id: string): Promise<Attachment>;
    listForRecord(recordId: string): Promise<Attachment[]>;
    open(id: string): Promise<{ uri: string; mimeType: AttachmentMimeType; name: string; close(): Promise<void> }>;
    sweep(): Promise<void>;
  }
  createAttachmentRepository(db: Database, deps: DataDeps, ownerId: string, files: AttachmentFiles): AttachmentRepository
  createMemoryFiles(options?: { cacheUris?: string[] }): AttachmentFiles & {
    putSource(uri: string, bytes: Uint8Array): void; failSourceAfter(uri: string, bytes: number): void;
    failWritesAfter(bytes: number): void; stored(): Map<string, Uint8Array>; sourceExists(uri: string): boolean;
    viewCopies(): string[] }
  ```
  `storage_key = attachments/<file asset id>.pcf`. Sources whose URI starts with
  `file:///cache/` count as "inside the cache" in the fake.

- [ ] **Step 1: Write the failing tests** (`openReadyTestData`, a pet, one medical event, one
  vaccine, one prescription):
  - `attach` a JPEG, PNG and PDF fixture to each kind → resolves `state: 'READY'`, detected
    `mimeType`, `sizeBytes`, `version: 1`; `listForRecord` lists them oldest first; `get` returns
    one; `onProgress` was called with increasing fractions ending at 1.
  - the stored bytes decrypt (Task 2) to the source; a `.pdf` name holding PNG bytes → `image/png`.
  - change log after one attach: `file_asset.created`, `attachment.created`, and one or more
    `file_asset.checked`; no row's `fields` contains the file name; a `console` spy saw no call
    containing the name `Rabies – Max.pdf`.
  - limit: four attached, then two `attach` calls without awaiting the first → one row, the other
    `VALIDATION_FAILED` on `recordId` with the exact copy; FAILED and REJECTED files count.
  - inaccessible: malformed and unknown record IDs, another owner's record (`addOtherOwnerPet` +
    a raw insert), an appointment record → `NOT_FOUND`, no row. Archived pet's record →
    `NOT_FOUND`. Voided record → `CONFLICT` (voided copy). Bad name → `VALIDATION_FAILED` on `name`.
  - `remove`: hides the file from `get` (`NOT_FOUND`), `listForRecord` and `open`; frees a place in
    the limit; the stored `.pcf` still exists; logs `file_asset.removed`; `version` + 1. Stale
    `version` → `CONFLICT` with `details.current`. Removing a removed file → `null`, nothing
    written. Remove on a voided record or archived pet → `CONFLICT` / `NOT_FOUND`.
  - `listForRecord` of a voided record and of an archived pet's record still lists its files.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/attachments` — FAIL.
- [ ] **Step 3: Implement** the interface, the fake, input parsing and the repository per the
  design's steps 1–7 (sizes and failures beyond the happy path may throw for now; Task 5 finishes
  them). Read the files key once per call; create it (32 random bytes, hex) when missing. Yield to
  a macrotask (`await new Promise((r) => setTimeout(r, 0))`) after each chunk.
- [ ] **Step 4: Run** — PASS. **Commit** `MR-02: Attach, list and remove medical documents`.

### Task 5: Rejected, failed, cancelled and retried files

**Files:**
- Create: `apps/mobile/src/data/attachments/attachment-states.test.ts`
- Modify: `apps/mobile/src/data/attachments/attachment-repository.ts`

**Interfaces:**
- Consumes: Task 4's repository and fake.

- [ ] **Step 1: Write the failing tests:**
  - size 0 and 10,485,761 → `REJECTED`/`SIZE` without reading the source (fake counts reads);
    exactly 10,485,760 (a valid PDF padded inside a comment) → `READY`.
  - corrupt PDF, truncated JPEG, PNG without IEND → `REJECTED`/`DAMAGED`; `.jpg` holding `MZ…`,
    `.pdf` holding HTML → `REJECTED`/`TYPE` with `mimeType: null`; no `.part` and no `.pcf` left.
  - source read throws mid-file → `FAILED`, no `.part`; stored write throws (storage full) →
    `FAILED`; then `retry` with a working source → `READY`, `version` 2, `file_asset.retried`
    logged; retry with a stale `version` → `CONFLICT`; retry of READY/REJECTED → `CONFLICT`
    (retry copy); retry on a voided record → `CONFLICT`.
  - `open` refuses (`CONFLICT`, open copy) while ADDING, CHECKING, and for REJECTED and FAILED.
  - remove while the pipeline is mid-file (remove from inside `onProgress` at the first call) →
    `attach` resolves `null`, the row stays removed, no `.part`, no `.pcf`, never READY in the log.
  - every outcome (READY, REJECTED, FAILED, cancelled) discards a cache source; a source at
    `file:///documents/x.pdf` is never discarded.
  - the record's `version` and `updated_at` and `timeline.list` are unchanged by any of the above.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/attachments` — FAIL.
- [ ] **Step 3: Implement**: wrap the pipeline so every error after the row exists becomes FAILED
  (log the class name only); check `removed_at` every 16 chunks (~1 MiB) and on every state write
  (`… AND removed_at IS NULL`, `changes === 0` → cleanup and resolve `null`).
- [ ] **Step 4: Run** — PASS. **Commit** `MR-02: Reject, fail, cancel and retry attachments`.

### Task 6: Open, sweep, wiring and docs

**Files:**
- Create: `apps/mobile/src/data/attachments/attachment-open.test.ts`,
  `apps/mobile/src/data/expo-files.ts`
- Modify: `attachment-repository.ts`, `apps/mobile/src/data/open.ts` (`OpenEnv.attachmentFiles`,
  `PawCareData.attachments`, sweep after the owner step), `open.test.ts` (fake gets
  `createMemoryFiles()`), `expo-env.ts`, `apps/mobile/src/data/index.ts` (export the types and
  `AttachmentRepository`), `apps/mobile/AGENTS.md`, `docs/design/erd-and-flows.md`,
  `docs/backlog.csv`

**Interfaces:**
- Consumes: everything above.
- Produces: `PawCareData.attachments: AttachmentRepository`; `OpenEnv.attachmentFiles: AttachmentFiles`.

- [ ] **Step 1: Write the failing tests:**
  - `open` on a READY file → a view copy whose bytes equal the source and `mimeType`/`name`;
    `close()` deletes it; on a voided record and an archived pet's record it still opens.
  - a flipped stored byte, a deleted stored file, and a missing files key → `FILE_UNREADABLE`
    (unreadable copy), and no view copy left behind.
  - `sweep`: PENDING and SCANNING rows → FAILED (`file_asset.checked`); FAILED unchanged for 24 h →
    removed (`file_asset.abandoned`), 23 h 59 min → kept; every `.part` deleted; view copies
    cleared; a committed `.pcf` with no row stays; a committed `.pcf` whose row is still SCANNING
    (crash before the CLEAN write) stays and the row is FAILED; running it twice changes nothing more.
  - `openPawCareData` with the fake env exposes `data.attachments`, and a sweep that throws still
    returns `ready`.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data` — FAIL.
- [ ] **Step 3: Implement** `open` and `sweep`; wire `OpenEnv.attachmentFiles`; write
  `expo-files.ts` over `expo-file-system` (`File`, `Directory`, `Paths.document/attachments`,
  `Paths.cache/pawcare-view`, `File.open()` handles, `discardSource` only under `Paths.cache.uri`)
  and `expo-secure-store` with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`. Check the SDK 58
  `expo-file-system` docs for `FileHandle` before writing it.
- [ ] **Step 4: Docs:** `AGENTS.md` data-layer bullet for `attachments` (methods, states,
  `onProgress`, `open`/`close`, watch `['attachments','file_assets']`, no plain copies, structure
  check only, never "scanned"/"verified" copy); `erd-and-flows.md` implementation status for
  FILE_ASSETS/ATTACHMENTS with the two REJECTED-only relaxations; backlog `MR-02` → `In Review`.
- [ ] **Step 5: Verify** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`
  — all pass (e2e needs the Postgres container; if unavailable, say so).
- [ ] **Step 6: Commit** `MR-02: Open attachments, clean up after interruptions, and wire the data layer`.

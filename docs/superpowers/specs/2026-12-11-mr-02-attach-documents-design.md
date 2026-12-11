# MR-02 — Attach medical documents (phone data layer)

Story: `docs/spec/epics/MR.md` MR-02. Refinement for local-first: `docs/decisions.md`, 11 Dec 2026
("Attachments in release 1"). Screens are MR-02-APP; this design covers `apps/mobile/src/data`
and `packages/core` only.

## Intent

An owner keeps the paper behind a health record: a lab report, a vaccine card, a photo of a
prescription label. They add it to a saved medical, vaccine or prescription record by taking a
photo, choosing one from the library, or picking a file, and later open it from the record. The
health data never leaves the phone in release 1, so the file is checked, encrypted and kept in the
app's private storage, and it opens only inside PawCare.

## Goals

- Attach a JPEG, PNG or PDF of at most 10 MB to an active MEDICAL, VACCINE or PRESCRIPTION record
  of an active pet; at most five files per record that the owner hasn't removed.
- Check the bytes, not the name: the file's signature and structure decide whether it is a JPEG,
  PNG or PDF and whether it is whole. This stands in for the malware scan until AUTH-01 uploads.
- Encrypt every stored file with a key kept in `expo-secure-store`, using `@noble/ciphers`.
- Show each file's state (being added, checking, ready, rejected, failed) through a live query, with
  retry for failed files and remove for any file.
- Open a ready file for the in-app viewer as a short-lived decrypted copy in the app's cache.
- Removal hides the file for good (no listing, no opening); the encrypted bytes stay until FN-02.
- Clean up after interruptions: unfinished files fail on the next start, abandoned ones are removed
  after 24 hours, and no plain copy of a health document is left in the cache.

## Non-goals

- Screens, pickers, camera permission, progress UI and the PDF renderer (MR-02-APP).
- Pet photo and owner avatar (PF-PHOTO). The `purpose` column is created for them, but only
  `ATTACHMENT` is written.
- A real malware scan, upload, download links, sharing or "open in another app" (AUTH-01 and later).
- Attachments on appointments (the ERD allows medical, vaccine and prescription only).
- Thumbnails, renaming a file, reordering, or moving a file to another record.
- Export of attachments (LOCAL-02) and their deletion (FN-02); both are noted below as follow-ups.

## Anti-goals

- No plain copy of a health document left on disk: not in the attachments folder, and not in the
  cache once the file has been taken in or the viewer has closed.
- No claim the app can't back up: nothing in the data layer's messages says "scanned", "virus-free"
  or "verified". A ready file is "checked", and the record stays Owner-entered.
- No file name, URI, path or health text in logs or `change_log`: field names only, as everywhere.
- No automatic effect on the record: a failed or rejected file never changes the record, its
  version or the timeline (the flowchart's "the saved record remains valid").

## Constraints

- Local-first data layer rules (`apps/mobile/AGENTS.md`, "Data layer"): repositories over
  `Database.read/write`, one serialised queue, never nest calls, owner scoping on every query,
  `change_log` in the same transaction, bound parameters only, append-only migrations.
- Tests run on Node (`openTestData`), so platform access goes through an interface with a Node
  fake, like `OpenEnv` in `open.ts`. The Expo implementation is thin and not unit-tested.
- `expo-file-system` 58 (installed) reads and writes in chunks: `File.open()` gives a `FileHandle`
  with `readBytes(n)` / `writeBytes(bytes)`. `Paths.document` and `Paths.cache` are app-private.
- The phone schema mirrors the parked server's `file_assets` / `attachments` so data later uploads
  as a copy. Two phone-only relaxations, both on REJECTED rows that never upload, are listed below.
- Encryption runs on the JavaScript thread. 10 MB must not freeze the screen.

## Approaches

How the files get encrypted was the one open choice (decision 2 had already chosen encrypted files
over database BLOBs and over plain files relying on the OS):

1. **Pure JavaScript, `@noble/ciphers` — chosen by the user.** Audited, no native code; the same
   code runs in Expo Go, development builds and the Node tests. Slower: a 10 MB file may take a few
   seconds on a mid-range Android phone, so the work is chunked and yields between chunks.
2. **Native, `react-native-quick-crypto`.** Fast, but adds two native modules, doesn't run in
   Expo Go, and the tests would exercise a different implementation than the phone runs.

Chosen: 1, because one tested code path matters more here than speed, and only the cipher step
changes if device timing turns out too slow.

## Design

### Schema — migration `0014-attachments`

`file_assets` (mirrors the server's table; phone names in brackets where they differ):

| Column | Type and rule |
| --- | --- |
| `id`, `owner_id` | TEXT UUIDv7 (`length(id) = 36`); `owner_id` → `owners(id)`; `UNIQUE (owner_id, id)` |
| `storage_key` (server `object_key`) | TEXT, unique, 1–512; `attachments/<id>.pcf`, relative to `Paths.document` |
| `original_name` | TEXT, trimmed length 1–255; never logged |
| `mime_type` | `image/jpeg`, `image/png`, `application/pdf`; NULL only when not CLEAN (see relaxations) |
| `size_bytes` | INTEGER, 1–10,485,760 (see relaxations) |
| `purpose` | `ATTACHMENT`, `PET_PHOTO`, `OWNER_AVATAR`; profile purposes need an image type, as on the server |
| `scan_status` | `PENDING_UPLOAD`, `SCANNING`, `CLEAN`, `REJECTED`, `FAILED` |
| `reject_reason` | `TYPE`, `SIZE`, `DAMAGED`; set iff `scan_status = 'REJECTED'` (phone only) |
| `removed_at` | ISO UTC or NULL |
| `created_at`, `updated_at` | ISO UTC with milliseconds |
| `version` | INTEGER ≥ 1 |

`attachments`: `id`, `owner_id`, `record_id`, `record_kind` (`MEDICAL`, `VACCINE`, `PRESCRIPTION`),
`file_asset_id` (unique per owner), `created_at`. Composite FKs:
`(owner_id, record_id, record_kind) → care_records(owner_id, id, kind)` and
`(owner_id, file_asset_id) → file_assets(owner_id, id)`. `care_records` already has
`UNIQUE (owner_id, id, kind)` (0003) for the first FK. Index `attachments (owner_id, record_id)`.

The `attachments` row is written together with its `file_assets` row when the file is first taken in
(erd-review item 5, as the server does), so a pending, failed or rejected file is already linked to
its record and counts toward the limit.

Phone-only relaxations, both limited to `scan_status = 'REJECTED'` rows, whose bytes are never kept
and which AUTH-01 doesn't upload:

- `mime_type` is NULL when the bytes are none of the three types (`reject_reason = 'TYPE'`).
- `size_bytes` may be 0 or above 10 MB when `reject_reason = 'SIZE'`.

`change_log` is rebuilt (as in 0011) to accept the entity types `file_asset` and `attachment`.

### Shared rules — `packages/core` (`file-rules.ts`)

- `MAX_ATTACHMENT_BYTES = 10_485_760`, `MAX_ATTACHMENTS_PER_RECORD = 5`.
- `normalizeAttachmentName(name)`: trimmed 1–255 characters, no `/`, `\`, control characters
  (C0, DEL, C1) or bidirectional overrides and isolates (U+202A–U+202E, U+2066–U+2069).
- A streaming checker, `createFileCheck()`: fed chunk by chunk, then `finish()` returns
  `{ ok: true, mimeType }` or `{ ok: false, reason: 'TYPE' | 'DAMAGED' }`. It keeps only the first
  bytes and a short tail, never the whole file.
  - JPEG: starts `FF D8 FF`; its header segments are walked to the image data (SOS), so an EXIF
    thumbnail's own end marker is skipped, and an EOI marker (`FF D9`) must follow. Data after it
    is allowed (motion photos and some cameras append it). Changed after the final review, 11 Dec
    2026: the first rule (the file must end with EOI) would have rejected ordinary phone photos.
  - PNG: the 8-byte signature, `IHDR` as the first chunk, and an `IEND` chunk.
  - PDF: starts `%PDF-1.` or `%PDF-2.`; `%%EOF` within the last 1,024 bytes.
  - Anything else, HEIC, ZIP, executables (`MZ`, `\x7FELF`) and HTML/SVG included, is `TYPE`.
  - Structure only, chosen by the user: PDFs with scripts, launch actions or embedded files are
    not rejected. The in-app viewer never runs or opens them and the file never leaves PawCare;
    AUTH-01's real malware scan covers them before any upload.
- New error code `FILE_UNREADABLE` (a ready file's bytes or key are missing or fail to decrypt).
- Plain TypeScript, no React Native or Node APIs; Vitest specs with byte fixtures.

### Encrypted file format

- One files key: 32 random bytes in `expo-secure-store` under `pawcare-files-key`,
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY` like the database key. Created on first use; separate from the
  database key, so "Start fresh" (which retires the database) doesn't touch it.
- XChaCha20-Poly1305 from `@noble/ciphers`, in 64 KiB chunks using the STREAM construction: a
  header (`PCF1`, format version, a 16-byte random nonce prefix), then each chunk sealed with
  nonce = prefix ‖ 7-byte chunk counter ‖ last-chunk flag, and the asset `id` as associated data.
  Reordered, truncated, swapped or edited chunks fail to decrypt.
- Each chunk is processed then the loop yields (`await` a macrotask) so the screen keeps
  responding.

### Platform interface — `AttachmentFiles` (`src/data/attachments/files.ts`)

What the repository needs from the platform, faked in tests (`src/data/testing/memory-files.ts`
or a temp folder on Node) and wired in `expo-files.ts` (not unit-tested, like `expo-env.ts`):

- `sourceSize(uri)`, `openSource(uri)` → `{ read(n), close() }`, `discardSource(uri)` (deletes it
  only when it is inside `Paths.cache`, which is where the pickers copy files).
- `createStored(key)` → `{ write(bytes), close() }` for `<key>.part`, `commitStored(key)` (rename
  `.part` to final), `openStored(key)`, `deleteStored(key)` (`.part` only), `listParts()`.
- `writeViewCopy(name, chunks)` → a `file://` URI under `Paths.cache/pawcare-view/`,
  `deleteViewCopy(uri)`, `clearViewCopies()`.
- `keys.get` / `keys.set` and `randomBytes(n)`, as in `OpenEnv`.

### Repository — `attachments` (`src/data/attachments/attachment-repository.ts`)

Public shape (exported from `src/data/index.ts`):

```ts
type AttachmentState = 'ADDING' | 'CHECKING' | 'READY' | 'REJECTED' | 'FAILED';
// ADDING = PENDING_UPLOAD, CHECKING = SCANNING, READY = CLEAN: plain names for the screens.

interface Attachment {
  id: string;                 // the attachments row
  recordId: string;
  recordKind: 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION';
  name: string;
  mimeType: 'image/jpeg' | 'image/png' | 'application/pdf' | null;
  sizeBytes: number;
  state: AttachmentState;
  rejectReason: 'TYPE' | 'SIZE' | 'DAMAGED' | null;
  createdAt: string;
  version: number;            // the file asset's version
}
```

- `attach({ recordId, sourceUri, name }, { onProgress? })`
  1. Validates before anything is written: the record is the owner's, of an attachable kind,
     ACTIVE, and its pet is active (otherwise `NOT_FOUND`, or `CONFLICT` for a voided record, as
     MR-04 does); `name` passes `validateAttachmentName` (field `name`); fewer than five files not
     removed on the record (field `recordId`: "A record can hold up to 5 files. Remove one to add
     another."). The count and the insert happen in one write, so two quick attaches can't both
     take the fifth place.
  2. One write inserts `file_assets` (`PENDING_UPLOAD`, version 1) and `attachments`, and logs both.
     From here `attach` never throws: every outcome is a state, and it resolves with the final
     `Attachment`.
  3. A size of 0 or over 10 MB (from `sourceSize`) ends at `REJECTED`/`SIZE` without reading.
  4. Reads the source in 64 KiB chunks: feeds the checker, encrypts, writes `<key>.part`, reports
     `onProgress(bytesDone / size)`. Every ~1 MiB it reads `removed_at` and stops if the owner
     removed the file meanwhile ("deletion during scanning").
  5. Then sets `SCANNING`, runs `finish()`, and either commits the `.part` and sets `CLEAN` with the
     detected `mime_type`, or deletes the `.part` and sets `REJECTED` with its reason.
  6. A read or write error (source gone, storage full, interrupted) deletes the `.part` and sets
     `FAILED`.
  7. `discardSource(sourceUri)` runs whatever the outcome.
  Each state change is a short write that matches `removed_at IS NULL` and logs `scan_status`
  (plus `mime_type` when it is set). If a write matches no row, the file was removed: the `.part`
  is deleted and `attach` resolves with the removed state hidden (it returns `null`).
- `retry({ id, version, sourceUri, name? }, { onProgress? })`: a `FAILED` file only (others:
  `CONFLICT`), on a record that still accepts files. Bumps `version`, resets to `PENDING_UPLOAD`,
  and runs steps 3–7 again. The source must be given again, because the picker's copy is
  discarded after each attempt; the screen keeps it in memory for an immediate retry, or asks the
  owner to choose the file again.
- `remove({ id, version })`: any state. Sets `removed_at`, bumps `version`, logs `removed_at`. A
  stale `version` gives `CONFLICT` with the current attachment; removing a removed file returns
  `null` (already done). The encrypted bytes stay (decision 4); a `.part` is deleted.
- `get(id)` and `listForRecord(recordId)`: files not removed, oldest first (`created_at`, `id`);
  records of voided records and archived pets included (history stays readable). Unknown, removed
  or another owner's: `NOT_FOUND` / `[]` for an unknown record.
- `open(id)`: a `READY` file only (others: `CONFLICT`; removed or unknown: `NOT_FOUND`). Decrypts
  to a view copy and returns `{ uri, mimeType, name, close() }`; `close()` deletes the copy. A
  missing key or file, or a failed tag check, gives `FILE_UNREADABLE`.
- `sweep()`, run once when the data opens (in `openPawCareData`, after the owner step; failures
  are logged by class name and never block opening):
  - `PENDING_UPLOAD` / `SCANNING` rows become `FAILED` (nothing can be running at open).
  - `FAILED` rows not changed for 24 hours are removed (`removed_at`), the abandoned-upload cleanup.
  - Every `.part` file is deleted, and the view-copy folder is cleared.
  - It never deletes a finished `.pcf` file, even one with no row (for example after "Start fresh").
- Watch `['attachments', 'file_assets']` with `useLiveQuery`.

Version rule (my call): `version` changes only on the owner's actions (attach, retry, remove), not on
the pipeline's own state changes, so "Cancel" while a file is being added doesn't conflict with
the progress it is cancelling. The pipeline still checks `removed_at` before every write.

Voided records and archived pets (decision 6, extended as my call): no attach or retry; listing
and opening still work. Removal works on a voided record (the user's call after review, 11 Dec
2026: a record can't be un-voided, so a wrong document must still be removable); an archived pet's
records stay read-only (`NOT_FOUND`) until the pet is restored. A rejected file on a record voided
afterwards stays listed until the owner removes it.

### Change log

- Attach: `file_asset` `create` with `storage_key, original_name, mime_type, size_bytes, purpose,
  scan_status`; `attachment` `create` with `record_id, record_kind, file_asset_id`.
- State changes: `file_asset` `update` with `scan_status` (and `mime_type`, `reject_reason` when
  set). Retry: `retry`. Remove: `remove` with `removed_at`. Field names only.

## Tests (mapped to the story)

Acceptance criteria:

- AC1 — attach a JPEG, a PNG and a PDF to a medical, a vaccine and a prescription record: each ends
  READY with the detected type, lists on its record, and opens to the same bytes.
- AC1 — the byte rules: exactly 10,485,760 bytes READY; one more and 0 bytes REJECTED/SIZE; a
  sixth file refused (field `recordId`) with pending, failed and rejected files counted; a removed
  file frees its place.
- AC1 — "linked only after the check passes": a file isn't openable before READY.
- AC2 — while adding, checking, rejected or failed, `open` refuses; `listForRecord` shows the state;
  retry works from FAILED; remove works from every state.
- AC3 — `open` on the owner's READY file returns a URI whose bytes match; `close()` deletes it;
  after `remove`, `open`, `get` and the listing all refuse, and the stored `.pcf` still exists.

Edge cases:

- Corrupt PDF (no `%%EOF`), truncated JPEG, PNG without `IEND`: REJECTED/DAMAGED.
- Disguised executable: `.jpg` holding `MZ…`, and `.pdf` holding HTML: REJECTED/TYPE. A `.pdf`
  name holding PNG bytes: READY as `image/png`.
- Interrupted transfer: a source read that throws mid-way gives FAILED and no `.part`; after a
  simulated restart, a PENDING row becomes FAILED in `sweep`.
- Storage outage: a stored write that throws gives FAILED; retry with a working store gives READY.
- Deletion during scanning: remove while the pipeline is mid-file; it stops, deletes the `.part`,
  and the row stays removed.
- "Expired URLs": a closed view copy is gone; `sweep` clears copies left by a crash.
- Abandoned uploads: FAILED for 24 hours is removed by `sweep`; 23 hours isn't.
- Health details in names: a name like "Rabies – Max.pdf" appears in no `change_log` row and no
  `console` call (spy).

Shared requirements and rules:

- Another owner's record or attachment ID: `NOT_FOUND` on every method, nothing counted or named.
- Voided record: attach and retry `CONFLICT`; remove works; existing files list and open. Archived
  pet: attach, retry and remove `NOT_FOUND`; existing files list and open. Appointment record:
  `NOT_FOUND`.
- Stale `version` on remove and retry: `CONFLICT` with the current attachment.
- Encryption: the stored file contains none of the source bytes in order; a flipped byte, a
  swapped chunk and a truncated file each give `FILE_UNREADABLE`; a different asset's associated
  data fails.
- Schema tests for 0014: every CHECK, the composite FKs across owners, the REJECTED-only
  relaxations, and an upgrade from a 0013 database keeping its `change_log`.
- Core specs: each signature and structure rule, the name rule, and chunk boundaries (markers split
  across chunks).

Not applicable on the phone, as for earlier stories: idempotent retry with a request ID (returns
with the server), pagination (at most five rows), time zones (no date-only facts; instants are UTC).

## Left to the builder

- Chunk size, and how often the removed check runs, within the bounds above.
- Whether the Node fake keeps files in memory or in a temp folder.
- Exact field-error wording beyond the limit message above.
- Where the view-copy folder name and the `.pcf` header constants live.

## Follow-ups

- **MR-02-APP**: pickers (`expo-image-picker` with JPEG output, since iOS can return HEIC;
  `expo-document-picker` copying to the cache), camera permission, the list with states, Retry and
  Remove, progress from `onProgress`, the in-app image viewer and a PDF renderer (needs a development
  build). The demo copy "Only PDF, JPG, PNG or HEIC up to 10 MB" must drop HEIC: the spec allows
  JPEG, PNG and PDF only.
- **FN-02**: delete the `attachments/` folder, the view-copy folder and `pawcare-files-key`.
- **LOCAL-02**: export the `.pcf` files with their key (or re-encrypt for the export).
- **AUTH-01**: upload READY files and run a real malware scan.
- **LOCAL-01-IOS**: on iOS, keep `attachments/` out of iCloud backup (the files are useless without
  the device-only key, but shouldn't travel).
- Device check: time to add a 10 MB file on the reference Android phone.

## Documentation

- `apps/mobile/AGENTS.md`, "Data layer": the `attachments` contract, states, `onProgress`, `open`
  and `close()`, the watch list, and "no plain copies".
- `docs/design/erd-and-flows.md`: implementation status for FILE_ASSETS / ATTACHMENTS on the phone
  and the two REJECTED-only relaxations.

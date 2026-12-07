# MR-04 Correct or Void a Medical Event Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can correct an Active medical event, or void it with a reason, on the phone data
layer, with version conflicts, the change log, and voided records listed on request.

**Architecture:** Two new methods on `MedicalRepository` (`update`, `void`) and an `includeVoided`
option on `listForPet`, all in `apps/mobile/src/data/medical`. The void step and the editable-record
read are shared helpers in `care-records/care-record.ts` for `VC-01-EDIT`/`VC-02-EDIT`; the reason
rule lives in `@pawcare/core`. No migration: `care_records` already has `version`, `status`,
`void_reason`, `voided_at`.

**Tech Stack:** TypeScript, SQLite (`expo-sqlite`; tests on the Node connection), Vitest,
`@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-07-mr-04-correct-void-medical-event-design.md`; story
`docs/spec/epics/MR.md` (MR-04).

## Global Constraints

- Follow `pets.update` (`apps/mobile/src/data/pets/pet-repository.ts:186-221`) for the version
  check: conditional `UPDATE … WHERE version = ?`, `CONFLICT` with `details.current`.
- Refusal order: shape (`VALIDATION_FAILED`) → `NOT_FOUND` (malformed/unknown/other owner's ID, or
  the record's pet is archived) → already voided (`CONFLICT`) → stale `version` (`CONFLICT`) → field
  rules (`VALIDATION_FAILED`, all together) → before-birth (`CONFIRMATION_REQUIRED`).
- Void reason: trimmed, 1–500 code points; error `Enter a reason of 1–500 characters.`
- `change_log` holds field names only: `medical_event.updated` (changed fields),
  `medical_event.voided` (`['status', 'voidReason']`). Never the reason or values.
- Conflict messages: stale `This medical event was changed elsewhere. Review the latest version and
  try again.`; voided `This medical event was voided and can't be changed.`
- After editing `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests.
- Commits: `MR-04: <imperative summary>`, no Claude trailers.
- Before calling the work done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build &&
pnpm test && pnpm test:e2e`.

## Review Focus

1. Editing the title of a record already dated before the pet's birth must not ask for
   confirmation again (date unchanged) → Task 2, `does not re-check an unchanged date`.
2. A stored date that is "future" for today's clock (owner moved zones west) must still allow
   editing other fields → Task 2, same test with a clock set before the stored date.
3. A stale screen: read v1, void elsewhere, then edit with v1 → `CONFLICT` whose `current` shows
   Voided (voided check before version check) → Task 3, `refuses to edit a voided record`.
4. A failed update or void leaves nothing half-written: version, subtype row and log unchanged →
   Task 2 and Task 3, `writes nothing when refused`.
5. Paging with `includeVoided: false` when the cursor's record was voided between pages → Task 4,
   `continues after a cursor that was voided`.

---

### Task 1: The void reason rule in core

**Files:**

- Create: `packages/core/src/void-rules.ts`, `packages/core/src/void-rules.spec.ts`
- Modify: `packages/core/src/index.ts` (export)

**Interfaces:**

- Produces: `normalizeVoidReason(value: string): string | RuleError` from `@pawcare/core`.

- [ ] **Step 1: Write the failing spec** — `normalizeVoidReason`:
  - trims: `' Wrong pet '` → `'Wrong pet'`
  - `''`, `'   '`, `'a'.repeat(501)` → `{ error: 'Enter a reason of 1–500 characters.' }`
  - code points: `'🐾'.repeat(500)` passes, `'🐾'.repeat(501)` fails
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core test void-rules` → FAIL (module missing).
- [ ] **Step 3: Implement** with `normalizeOptionalText(value, 500, …)` from `pet-rules.js`, as
      `normalizeMedicalTitle` does; export from `index.ts`.
- [ ] **Step 4: Run** the spec → PASS; then `pnpm --filter @pawcare/core build`.
- [ ] **Step 5: Commit** `MR-04: Add the void reason rule`.

### Task 2: `medical.update`

**Files:**

- Modify: `apps/mobile/src/data/types.ts` (add `UpdateMedicalEventInput`),
  `apps/mobile/src/data/index.ts` (export it),
  `apps/mobile/src/data/medical/medical-input.ts` (add `parseUpdateMedicalEventInput`),
  `apps/mobile/src/data/care-records/care-record.ts` (add `readEditableCareRecord`),
  `apps/mobile/src/data/medical/medical-repository.ts` (add `update`)
- Create: `apps/mobile/src/data/medical/medical-update.test.ts`

**Interfaces:**

- Consumes: existing `normalizeMedicalTitle`, `normalizeMedicalNotes`, `normalizeProviderName`,
  `checkMedicalEventDate`, `beforeBirthWarning`, `readActivePet`, `ownerToday`, `conflict`,
  `VERSION`, `MAX_INT4`.
- Produces:
  ```ts
  // types.ts — `null` clears notes/providerName; the other fields can't be null.
  export interface UpdateMedicalEventInput {
    id: string;
    version: number;
    eventType?: MedicalEventType;
    title?: string;
    occurrenceDate?: string;
    notes?: string | null;
    providerName?: string | null;
    confirmBeforeBirth?: boolean;
  }
  // care-record.ts — the record if its pet is active, else undefined (malformed ID included).
  export interface EditableCareRecord {
    id: string;
    pet_id: string;
    status: 'ACTIVE' | 'VOIDED';
    version: number;
    occurrence_date: string;
  }
  export function readEditableCareRecord(
    c: SqlConnection,
    ownerId: string,
    id: string,
    kind: 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION',
  ): Promise<EditableCareRecord | undefined>;
  // MedicalRepository
  update(input: UpdateMedicalEventInput): Promise<MedicalEvent>;
  ```

- [ ] **Step 1: Write the failing tests** in `medical-update.test.ts` (copy the `rejection`,
      `fieldsOf`, `withPet` helpers from `medical-repository.test.ts`; for a later clock build a second
      repository with `createMedicalRepository(db, { ...deps, now: () => later }, ownerId)`):
  - `corrects fields and keeps history`: create (v1), update title/eventType/notes/providerName at a
    later clock → returned record has the new values, `version: 2`, `createdAt` unchanged,
    `updatedAt` = later instant; `get` returns the same; the newest `change_log` row is
    `{ action: 'medical_event.updated', entity_version: 2, fields: '["eventType","title","notes","providerName"]' }`
    (order of `COLUMNS`-style map: eventType, title, occurrenceDate, notes, providerName).
  - `changes the date on the care record`: update `occurrenceDate` → `timeline.list` orders by the
    new date.
  - `clears notes and provider with null`; `stores blank notes as null`.
  - `returns the record unchanged when nothing changed`: same values, matching version → `version: 1`,
    no new log row; with a stale version → `CONFLICT`.
  - `refuses a stale version`: two updates both sent with v1 → second is `CONFLICT`,
    `details.current.version === 2`.
  - `refuses the future date and keeps other errors`: `{ title: '', occurrenceDate: '2026-11-25' }` →
    `VALIDATION_FAILED` with both `title` and `occurrenceDate` (the `FUTURE` copy).
  - `asks before a date before birth`: pet born `2026-01-01`, update date to `2025-06-01` →
    `CONFIRMATION_REQUIRED`; with `confirmBeforeBirth: true` → saved.
  - `does not re-check an unchanged date`: record dated before birth (created with confirm) → update
    title only, and again sending the same `occurrenceDate` → saved, no confirmation; and a
    repository whose clock is before the stored date can still update the title (Review Focus 1, 2).
  - `is not found for unknown, malformed, another owner's, or an archived pet's record`
    (`addOtherOwnerPet`; archive with `UPDATE pets SET archived_at = …`).
  - `rejects bad shapes`: unknown key → `NOT_ALLOWED`; missing `version` or `0` or `1.5` → `VERSION`;
    `title: null` → `INVALID`; `eventType: 'X'` → `CHOOSE_EVENT_TYPE`; `petId` → `NOT_ALLOWED`.
  - `writes nothing when refused`: after a `VALIDATION_FAILED` and a `CONFLICT`, `care_records.version`,
    the `medical_events` row and the `change_log` count are unchanged (Review Focus 4).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/medical/medical-update` → FAIL.
- [ ] **Step 3: Implement.**
  - `parseUpdateMedicalEventInput(input: unknown): UpdateMedicalEventInput` — allowed keys `id`,
    `version`, `eventType`, `title`, `occurrenceDate`, `notes`, `providerName`,
    `confirmBeforeBirth`; checks as `parseUpdatePetInput` (`pets/pet-input.ts:79-97`).
  - `readEditableCareRecord` joins `pets` on `(owner_id, pet_id)` with `archived_at IS NULL`; `UUID`
    test first.
  - `update`: `db.write(['care_records', 'medical_events', 'change_log'], …)`; follow the refusal
    order. A sent field counts as changed only if its normalized value differs from the stored one;
    the date rules and before-birth warning run only when `occurrenceDate` changed. Update
    `care_records` (`occurrence_date` if changed, `version + 1`, `updated_at`) with
    `WHERE owner_id = ? AND id = ? AND version = ? AND status = 'ACTIVE'`, then the
    `medical_events` columns; log `medical_event.updated`.
- [ ] **Step 4: Run** the test file, then all of `src/data/medical` → PASS.
- [ ] **Step 5: Commit** `MR-04: Correct a medical event`.

### Task 3: `medical.void`

**Files:**

- Modify: `types.ts` (add `VoidMedicalEventInput`), `index.ts` (export),
  `medical/medical-input.ts` (add `parseVoidMedicalEventInput`),
  `care-records/care-record.ts` (add `voidCareRecord`), `medical/medical-repository.ts` (add `void`)
- Create: `apps/mobile/src/data/medical/medical-void.test.ts`

**Interfaces:**

- Consumes: `normalizeVoidReason` (Task 1), `readEditableCareRecord` (Task 2).
- Produces:
  ```ts
  export interface VoidMedicalEventInput { id: string; version: number; reason: string }
  // care-record.ts — sets VOIDED, reason, voided_at = at, version + 1, updated_at = at, only when
  // ACTIVE and at `version`. Returns the number of rows changed (0 = conflict).
  export function voidCareRecord(
    c: SqlConnection,
    row: { ownerId: string; id: string; version: number; reason: string; at: string },
  ): Promise<number>;
  // MedicalRepository
  void(input: VoidMedicalEventInput): Promise<MedicalEvent>;
  ```

- [ ] **Step 1: Write the failing tests** in `medical-void.test.ts`:
  - `voids with a reason`: void at a later clock with `' Wrong pet '` → `status: 'VOIDED'`,
    `voidReason: 'Wrong pet'`, `voidedAt` = `updatedAt` = later instant, `version: 2`; log row
    `{ action: 'medical_event.voided', entity_version: 2, fields: '["status","voidReason"]' }` and
    no log text contains `Wrong pet`.
  - `hides it from active views`: `listForPet` without `includeVoided` and `timeline.list` omit it;
    `timeline.list({ includeVoided: true })` shows it; `get` still returns it.
  - `needs a reason of 1–500 characters`: `''`, `'   '`, 501 chars → `VALIDATION_FAILED` on `reason`;
    missing → `REQUIRED`; `5` → `INVALID`.
  - `refuses a stale version` → `CONFLICT`, `current.version === 2` after an update.
  - `refuses to void twice` → `CONFLICT`, `current.status === 'VOIDED'`.
  - `refuses to edit a voided record`: `update` with the voided record's current version, and with
    the old v1 → `CONFLICT` with `current.status === 'VOIDED'` both times (Review Focus 3).
  - `is not found for unknown, malformed, another owner's, or an archived pet's record`.
  - `writes nothing when refused` (Review Focus 4).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/medical/medical-void` → FAIL.
- [ ] **Step 3: Implement** `parseVoidMedicalEventInput` (keys `id`, `version`, `reason`),
      `voidCareRecord`, and `void` in the same write and refusal order as `update`.
- [ ] **Step 4: Run** `src/data/medical` and `src/data/timeline` tests → PASS.
- [ ] **Step 5: Commit** `MR-04: Void a medical event`.

### Task 4: Voided records in `listForPet`

**Files:**

- Modify: `medical/medical-repository.ts` (`listForPet` query), `medical/medical-list.test.ts`

**Interfaces:**

- Produces: `listForPet(petId: string, query?: { limit?: number; cursor?: string; includeVoided?: boolean }): Promise<MedicalEventPage>`.

- [ ] **Step 1: Write the failing tests** in `medical-list.test.ts`:
  - `lists voided records only when asked`: three events, void the middle → default omits it;
    `includeVoided: true` lists all three in date/ID order with the voided one's `status`.
  - `continues after a cursor that was voided`: page of 1 with the default, void the cursor's record,
    request the next page with that cursor → the next older active record (Review Focus 5).
  - `rejects includeVoided that is not a boolean` → `VALIDATION_FAILED` on `includeVoided`
    (`INVALID`).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/medical/medical-list` → FAIL.
- [ ] **Step 3: Implement**: report a non-boolean `includeVoided` in the same `VALIDATION_FAILED`
      as `parsePageQuery`'s `limit`/`cursor` errors (all field errors together), and filter `r.status = 'ACTIVE'` only when `includeVoided` is not `true`. The cursor
      lookup already ignores status; keep it so.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `MR-04: List voided medical events on request`.

### Task 5: Docs, backlog and full verification

**Files:**

- Modify: `apps/mobile/AGENTS.md:53` (the `medical.*` line), `docs/backlog.csv`,
  `docs/decisions.md` (decision log)

- [ ] **Step 1: Update `AGENTS.md`**: add `medical.update({ id, version, …changed fields })`,
      `medical.void({ id, version, reason })` and `includeVoided`; the refusal order; that a voided
      record and an archived pet's records are read-only; `null` clears notes/provider; date checks
      only when the date changes.
- [ ] **Step 2: Backlog**: MR-04 → `In Review`; add
      `MR-04-APP,Medical event edit and void screens on the phone data layer,Task,MR,High,Proposed,MR-04 LOCAL-01,docs/spec/epics/MR.md`
      after MR-04.
- [ ] **Step 3: Decisions**: one 2026-12-07 entry for the four calls in the design ("Calls Claude
      made"), marked as approved by the user with the design.
- [ ] **Step 4: Verify**: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test
&& pnpm test:e2e` → all pass (e2e needs the Postgres container; if it can't start, say so).
- [ ] **Step 5: Commit** `MR-04: Record the decisions and update the backlog`.

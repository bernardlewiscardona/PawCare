# VC-02 Record a Prescription Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can record an owner-entered prescription with its schedule (fixed daily times, As needed or Manual) on the phone, stored in their zone and following it when they change zone.

**Architecture:** The VC-01 pattern. Field rules in `packages/core/src/prescription-rules.ts`; migration 0007 adds `prescriptions` and `prescription_times` under the `care_records` parent; `src/data/prescriptions/` holds the repository (`create`, `get`, `listForPet`) built on the shared care-record steps; `owner.update` moves following prescriptions to a new zone in the same write. No dose occurrences or reminder rows (that is `RM-02-RX`).

**Tech Stack:** TypeScript, `@pawcare/core` (ESM, Vitest), Expo app data layer over SQLite (`node:sqlite` in tests), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-05-vc-02-record-prescription-design.md` (story: `docs/spec/epics/VC.md`, VC-02)

## Global Constraints

- Branch `VC-02-record-prescription`; commits `VC-02: <imperative summary>`, repo git identity, no Claude trailers.
- Never extend the parked API (`apps/api`). Mobile packages only via `expo install` (none needed).
- After editing `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests or typecheck see it.
- Owner scoping on every query; bound parameters only; an unknown, malformed or other owner's ID → `NOT_FOUND` with nothing leaked.
- `change_log` rows hold field names only — never medication, instructions or prescriber text.
- No dose calculation, unit conversion, or times inferred from instruction text. As needed / Manual never produce daily times.
- Planned / Active / Ended are derived on read, never stored.
- Copy (exact): `Enter a medication name of 1–150 characters.` · `Enter the dose instructions from your vet (up to 2,000 characters).` · `Enter a prescriber of up to 150 characters.` · `The end date can't be before the start date.` · `Enter a time between 00:00 and 23:59.` · `Add at least one dose time for a daily schedule.` · `Each dose time can be used once.` · `Add up to 24 dose times.` · `Only a daily schedule has dose times.` · start-date errors reuse `checkDate`'s `Enter a valid date.`
- Lengths count code points (as `normalizeOptionalText` does). Times in the contract are `HH:MM`; stored `HH:MM:SS`.
- Before saying done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` (`pnpm test:e2e` needs `apps/api/.env`; report if skipped).

## Review Focus

1. `dailyTimes` sent as a non-array, `null`, or an array with a non-string → `VALIDATION_FAILED` (`INVALID` on `dailyTimes`), never a crash or a SQL error. Test in Task 3.
2. Paging a pet whose prescriptions each have several times: `limit` counts prescriptions, not time rows, and every returned prescription has all its times. Test in Task 4.
3. A stale `owner.update` (wrong `version`) that would change the zone → `CONFLICT`, and no prescription moved, bumped or logged. Test in Task 5.
4. A prescription of an archived pet: `get` still returns it, `listForPet` lists it, and a zone change still moves it. Tests in Tasks 3, 4, 5.
5. Multi-byte text: 150 emoji medication name and 2,000 emoji instructions are accepted; 151 / 2,001 are not. Test in Task 1.

---

### Task 1: Prescription rules in core

**Files:**
- Create: `packages/core/src/prescription-rules.ts`, `packages/core/src/prescription-rules.spec.ts`
- Modify: `packages/core/src/index.ts` (export everything below)

**Interfaces:**
- Consumes: `checkDate`, `normalizeOptionalText` (`pet-rules.ts`), `checkDeliveryTime` (`reminder-rules.ts`, same `HH:MM` pattern and copy), `isRuleError`, `RuleError`.
- Produces:
  - `type ScheduleMode = 'FIXED_DAILY' | 'AS_NEEDED' | 'MANUAL'`; `SCHEDULE_MODES: readonly ScheduleMode[]`; `MAX_DAILY_TIMES = 24`
  - `normalizeMedicationName(value: string): string | RuleError`
  - `normalizeDoseInstructions(value: string): string | RuleError` (trims ends, keeps inner line breaks)
  - `normalizePrescriberName(value: string): string | null | RuleError` (blank → `null`)
  - `checkStartDate(value: string): string | RuleError`
  - `checkEndDate(value: string, startsOn: string): string | RuleError`
  - `checkDailyTimes(mode: ScheduleMode, times: readonly string[]): string[] | RuleError` (ascending copy)
  - `type PrescriptionLifecycle = 'PLANNED' | 'ACTIVE' | 'ENDED'`; `prescriptionLifecycle(dates: { startsOn: string; endsOn: string | null }, today: string): PrescriptionLifecycle`

- [ ] **Step 1: Write the failing spec** `prescription-rules.spec.ts`, one `describe` per function:
  - medication: `' Apoquel 16 mg '` → `'Apoquel 16 mg'`; `''`, `'   '`, `'a'.repeat(151)`, `'🐾'.repeat(151)` → name error; `'🐾'.repeat(150)` accepted.
  - instructions: `' 1 tablet\nwith food '` → `'1 tablet\nwith food'`; `''` and `'a'.repeat(2001)` / `'🐾'.repeat(2001)` → instructions error; `'🐾'.repeat(2000)` accepted.
  - prescriber: `'  '` → `null`; `' Dr Cruz '` → `'Dr Cruz'`; 150 ok, 151 → prescriber error.
  - start date: `'1999-01-01'` and `'2030-06-01'` accepted; `'2026-02-30'` → `{ error: 'Enter a valid date.' }`.
  - end date: equal to start accepted; a day before → end-date error; `'x'` → `Enter a valid date.`
  - daily times: `('FIXED_DAILY', ['20:00','08:00'])` → `['08:00','20:00']`; `[]` → at-least-one error; `['08:00','08:00']` → once error; 24 distinct (`00:00`…`23:00`) accepted, 25 (adding `23:30`) → up-to-24 error; `['24:00']`, `['9:00']`, `['08:00:00']` → time error; `('AS_NEEDED', [])` and `('MANUAL', [])` → `[]`; `('MANUAL', ['08:00'])` → only-daily error. Format errors are reported before the count and duplicate checks.
  - lifecycle with `today = '2026-12-05'`: start `'2026-12-06'` → PLANNED; start `'2026-12-05'`, no end → ACTIVE; end `'2026-12-05'` → ACTIVE; end `'2026-12-04'` → ENDED.
- [ ] **Step 2:** `pnpm --filter @pawcare/core test -- prescription-rules` → FAIL (module not found).
- [ ] **Step 3:** Implement `prescription-rules.ts` and export from `index.ts`.
- [ ] **Step 4:** `pnpm --filter @pawcare/core test && pnpm --filter @pawcare/core build` → all pass, build succeeds.
- [ ] **Step 5:** Commit `VC-02: Add the prescription field rules`.

### Task 2: Migration 0007

**Files:**
- Create: `apps/mobile/src/data/migrations/0007-prescriptions.ts`, `apps/mobile/src/data/migrations/schema-0007.test.ts`
- Modify: `migrations/index.ts` (register `migration0007`), `migrations/schema.test.ts:45` (expect `LATEST_VERSION`, not `6`), `src/data/database.ts` (`TableName` gains `'prescriptions' | 'prescription_times'`)

**Interfaces:**
- Produces: tables exactly as the spec's SQL block (copy it verbatim), with a header comment like 0004/0006: mirrors the PostgreSQL baseline; `inventory_item_id` has no FK yet (SQLite rejects an FK to a missing table) and is linked by the inventory story; `stopped_at` stays empty until VC-03; `local_time` is `HH:MM:SS` like PostgreSQL `time(0)`; `date(x) IS x` for dates.

- [ ] **Step 1: Write `schema-0007.test.ts`** in `schema-0004.test.ts`'s style (raw inserts over `openNodeConnection` + `migrate`; a PRESCRIPTION `care_records` parent). Tests:
  - accepts a full row and a minimal row (`ends_on`, `prescriber_name`, `inventory_item_id` null; defaults `follows_owner_zone = 1`, `schedule_version = 1`, `kind = 'PRESCRIPTION'`).
  - rejects: parent of kind `VACCINE`; `kind` other than PRESCRIPTION; blank or 151-char `medication_name`; 2,001-char `dose_instructions`; blank `prescriber_name`; `starts_on` `'2026-13-01'`; `ends_on` before `starts_on`; `schedule_mode 'DAILY'`; `time_zone ''`; `follows_owner_zone 2`; `schedule_version 0`.
  - `prescription_times`: accepts `'08:00:00'`; rejects `'25:00:00'`, `'09:00:30'`, `'9:00'`, a second `'08:00:00'` for the same prescription, an `id` not 36 long, and an `owner_id` other than the prescription's (composite FK).
  - the existing `schema-0006` test with a PRESCRIPTION reminder schedule against a VACCINE parent still fails on its FK.
- [ ] **Step 2:** `pnpm --filter mobile test -- schema-0007` → FAIL.
- [ ] **Step 3:** Write the migration; register it; update `TableName` and `schema.test.ts`.
- [ ] **Step 4:** `pnpm --filter mobile test -- migrations` → all pass.
- [ ] **Step 5:** Commit `VC-02: Add the prescriptions tables`.

### Task 3: Create and get a prescription

**Files:**
- Create: `apps/mobile/src/data/prescriptions/prescription-input.ts`, `prescription-repository.ts`, `prescription-repository.test.ts`
- Modify: `src/data/types.ts` (contract types), `src/data/index.ts` (export them and `ScheduleMode`), `src/data/open.ts` (`PawCareData.prescriptions`), `src/data/testing/test-data.ts` (`prescriptions`), `src/data/care-records/care-record.ts` (`insertCareRecord` kind accepts `'PRESCRIPTION'`)

**Interfaces:**
- Consumes: Task 1 rules; `readActivePet`, `readOwnedPetId`, `insertCareRecord`, `beforeBirthWarning` (care-record.ts); `recordChange`; `parsePageQuery`, `badCursor`, `UUID` (paging.ts); `asRecord`, `rejectUnknown`, `REQUIRED`, `INVALID` (shape.ts); `localDate` (core).
- Produces:
  - `Prescription`, `CreatePrescriptionInput`, `PrescriptionPage { data: Prescription[]; nextCursor: string | null }` exactly as the spec's contract block (`lifecycle: PrescriptionLifecycle`).
  - `interface PrescriptionRepository { create(input: CreatePrescriptionInput): Promise<Prescription>; get(id: string): Promise<Prescription>; listForPet(petId: string, query?: { limit?: number; cursor?: string }): Promise<PrescriptionPage> }` (`listForPet` may throw "not implemented" until Task 4).
  - `createPrescriptionRepository(db: Database, deps: DataDeps, ownerId: string): PrescriptionRepository`
  - `parseCreatePrescriptionInput(input: unknown): CreatePrescriptionInput`

- [ ] **Step 1: Write the failing tests** (`withPet` helper as in `vaccine-repository.test.ts`: Bea, Asia/Manila, now `2026-11-24T08:00:00Z`, pet Mochi born `2019-03-14`):
  - `records a daily prescription with every field`: input times `['20:00','08:00']` → result `toEqual` the full object with `dailyTimes: ['08:00','20:00']`, `timeZone: 'Asia/Manila'`, `followsOwnerZone: true`, `lifecycle: 'ACTIVE'` (start `2026-11-20`), `status: 'ACTIVE'`, `provenance: 'OWNER_ENTERED'`, `version: 1`; row counts: 1 care record, 1 prescription, 2 times, 1 care-record log; `care_records.occurrence_date = starts_on`; stored `local_time` values `'08:00:00'`, `'20:00:00'`.
  - `records only the required fields`: `prescriberName: null`, `endsOn: null`.
  - `AS_NEEDED and MANUAL store no times` (both modes, `dailyTimes: []`, zero time rows); and with `dailyTimes: ['08:00']` → `dailyTimes: ['Only a daily schedule has dose times.']`.
  - `a future start is Planned` (`2026-12-01` → PLANNED); `a past end is Ended`; lifecycle uses the prescription's zone: at `2026-11-24T17:00:00Z` (25 Nov in Manila), end `2026-11-24` → ENDED.
  - `returns every field error at once`: blank medication, blank instructions, end before start, `['08:00','08:00']` → four fields in one `VALIDATION_FAILED`; nothing written.
  - shape: missing `petId`/`medicationName`/`doseInstructions`/`startsOn`/`scheduleMode` → `REQUIRED`; unknown key → `NOT_ALLOWED`; `scheduleMode: 'DAILY'` → `INVALID`; **Review Focus 1:** `dailyTimes` as `'08:00'`, `null`, `[8]` → `INVALID` on `dailyTimes`.
  - before birth: start `2019-01-01` → `CONFIRMATION_REQUIRED` with `startsOn: ["This date is before Mochi's birth date. Save anyway?"]`; saved with `confirmBeforeBirth: true`; with a field error as well, `VALIDATION_FAILED` comes first.
  - `NOT_FOUND` for an archived, unknown, malformed and other owner's pet (`addOtherOwnerPet`), before field rules.
  - `change_log` row: `action 'prescription.created'`, `entity_type 'care_record'`, `fields` exactly the given names (`petId, medicationName, doseInstructions, startsOn, scheduleMode` + `prescriberName`/`endsOn`/`dailyTimes` when set); serialized log text contains neither the medication, instructions nor prescriber.
  - rollback: as VC-01's `leaves nothing behind when the change log fails` — spy on `deps.newId` to return valid IDs for the record and its time rows, then `'bad'` for the change-log row — rejects and leaves zero rows in all four tables.
  - `get`: returns the created one; another owner's, unknown and malformed IDs → `NOT_FOUND`; **Review Focus 4:** still returned after the pet is archived.
  - two prescriptions of the same medication on the same day both save (no warning).
- [ ] **Step 2:** `pnpm --filter mobile test -- prescription-repository` → FAIL.
- [ ] **Step 3:** Implement input parsing (allowed keys: the spec's input fields; `scheduleMode` must be one of `SCHEDULE_MODES`; `dailyTimes` an array of strings), then `create` and `get` in the VC-01 order: shape → active pet → rules (end date only checked once the start is valid; today from the owner's zone isn't needed for rules) → before-birth → one `db.write(['care_records','prescriptions','prescription_times','change_log'])` inserting with `time_zone` = the owner's `owners.time_zone`, `follows_owner_zone = 1`, one `prescription_times` row per time (`deps.newId()`, `HH:MM:00`). Read back as one row plus its times; `lifecycle` from `localDate(row.time_zone, deps.now())`. Wire `prescriptions` into `PawCareData`, `openTestData` and the `src/data` exports.
- [ ] **Step 4:** `pnpm --filter mobile test && pnpm --filter mobile typecheck` → pass.
- [ ] **Step 5:** Commit `VC-02: Record a prescription and its daily times`.

### Task 4: List a pet's prescriptions

**Files:**
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`, `prescription-repository.test.ts`

**Interfaces:**
- Consumes: Task 3's repository and row mapping.
- Produces: `listForPet` as `vaccines.listForPet`: ACTIVE care records only, `ORDER BY r.occurrence_date DESC, r.id DESC`, `parsePageQuery` (default 20, max 100), cursor looked up with `kind = 'PRESCRIPTION'` for this owner and pet (else `badCursor()`), unknown/other owner's pet → `NOT_FOUND`, archived pet allowed. Times for the page come from one `SELECT … WHERE owner_id = ? AND prescription_id IN (…)` query.

- [ ] **Step 1: Write the failing tests:** newest start first with ID tiebreak on equal starts; `limit: 2` gives `nextCursor`, the next page continues without overlap; a cursor from another pet or a vaccine ID → the generic cursor error; another owner's pet → `NOT_FOUND`; archived pet's prescriptions listed (**Review Focus 4**); **Review Focus 2:** three prescriptions with three times each, `limit: 2` → two items, each with its three sorted times, and `nextCursor` set; a voided care record (set `status = 'VOIDED'` with a raw update) is not listed.
- [ ] **Step 2:** `pnpm --filter mobile test -- prescription-repository` → the new tests FAIL.
- [ ] **Step 3:** Implement `listForPet`.
- [ ] **Step 4:** `pnpm --filter mobile test` → pass.
- [ ] **Step 5:** Commit `VC-02: List a pet's prescriptions`.

### Task 5: Follow the owner's zone, and docs

**Files:**
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts` (export the follow helper), `apps/mobile/src/data/owner/owner-repository.ts`, `apps/mobile/src/data/owner/owner-repository.test.ts` (or a new `prescriptions/zone-follow.test.ts`), `docs/backlog.csv`, `docs/decisions.md`, `apps/mobile/AGENTS.md`

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces: `followOwnerZone(c: SqlConnection, deps: DataDeps, ownerId: string, timeZone: string): Promise<void>` — for every prescription of the owner with `follows_owner_zone = 1 AND time_zone <> ?`: set `time_zone`, `schedule_version + 1`, and record one change (`entity_type 'care_record'`, `entityVersion` = the care record's current `version`, action `prescription.zone_followed`, fields `['timeZone','scheduleVersion']`). Care record `version` / `updated_at` unchanged. `owner.update` calls it inside its write, after its own conflict check, only when `timeZone` is among the changed fields; its write list becomes `['owners','prescriptions','change_log']`.

- [ ] **Step 1: Write the failing tests:** after `owner.update({ version, timeZone: 'America/Los_Angeles' })`, a following prescription reads `timeZone: 'America/Los_Angeles'`, `schedule_version = 2`, unchanged `dailyTimes` and `version: 1`, and one `prescription.zone_followed` log; a row set to `follows_owner_zone = 0` (raw update) keeps its zone and version; an archived pet's prescription moves (**Review Focus 4**); updating only `displayName`, or setting the same zone, moves nothing and logs nothing; **Review Focus 3:** a stale `version` with a new zone → `CONFLICT`, prescriptions unchanged, no new log rows.
- [ ] **Step 2:** Run the new tests → FAIL.
- [ ] **Step 3:** Implement `followOwnerZone` and call it from `owner.update`.
- [ ] **Step 4:** `pnpm --filter mobile test` → pass.
- [ ] **Step 5: Docs.**
  - `docs/backlog.csv`: VC-02 → `In Review`; RM-01 and RM-02 → `Done`; add after VC-02: `VC-02-APP,Prescription screens on the phone data layer,Task,VC,High,Proposed,VC-02 LOCAL-01,docs/spec/epics/VC.md` and `VC-02-EDIT,Correct or void a prescription,Task,VC,High,Proposed,VC-02 RM-02-RX,docs/spec/epics/VC.md`.
  - `docs/decisions.md`, entries dated 2026-12-05: VC-02 scope (no dose occurrences or reminders; `RM-02-RX` next); edits and voiding to `VC-02-EDIT` (MR-04 covers medical events only); the supply link deferred to the inventory story (column kept, no FK); the zone-follow rule (new zone + `schedule_version` bump, care record version unchanged, follows_owner_zone = 0 untouched).
  - `apps/mobile/AGENTS.md`, data-layer section: `prescriptions.create`, `get`, `listForPet` (VC-02); watch `['care_records','prescriptions','prescription_times']`; `dailyTimes` are `HH:MM` in `timeZone` and empty unless `FIXED_DAILY`; `lifecycle` is worked out when read (re-read on focus); show As needed / Manual as recorded, never as daily doses; no dose rows or reminders until `RM-02-RX`.
- [ ] **Step 6:** Full check from the repo root: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` → all pass (and `pnpm test:e2e` if `apps/api/.env` exists).
- [ ] **Step 7:** Commit `VC-02: Follow the owner's zone and record the decisions`.

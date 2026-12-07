# MR-03 Unified Pet Health Timeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the owner one chronological, filterable, paged view of a pet's recorded care (medical events, vaccines given, started prescriptions), each entry carrying the full record it links to.

**Architecture:** A new read-only `src/data/timeline` repository runs one keyset query over `care_records` (index `(owner_id, pet_id, occurrence_date, id)`) that applies the kind, date-range, voided and "prescription has started" filters, then reads the page's records in full through each kind's existing select and mapper. No migration, no `@pawcare/core` change.

**Tech Stack:** TypeScript, expo-sqlite / `node:sqlite` in tests (JSON1 available), Vitest, `@pawcare/core` (`checkDate`, `localDate`, `prescriptionLifecycle`).

**Spec:** `docs/superpowers/specs/2026-12-07-mr-03-health-timeline-design.md` (approved 7 Dec 2026). Background: `docs/spec/epics/MR.md` (MR-03), `docs/design/erd-and-flows.md` ("Timeline is a query/view").

## Global Constraints

- The timeline stores nothing: no table, no migration, no cached summary. An entry is its source record read now.
- Kinds: `MEDICAL`, `VACCINE`, `PRESCRIPTION` only (appointments are `MR-03-AP`). One entry per care record.
- Entry `date` is `care_records.occurrence_date`; no time is invented. `record` is exactly what the kind's own `get` returns; status lives only on `record`.
- A prescription is listed only once `occurrence_date <= localDate(prescriptions.time_zone, now)`, in SQL, with one `now` per call. This holds with `includeVoided` too.
- Voided records only with `includeVoided: true`.
- Order `occurrence_date DESC, id DESC`; keyset paging; `nextCursor` is the last entry's id; page 20 default / 100 max through `parsePageQuery`; a cursor that names no `MEDICAL`/`VACCINE`/`PRESCRIPTION` record of this owner and pet → `badCursor()`.
- Error order: shape and field rules (`VALIDATION_FAILED`, all failures together) → pet (`NOT_FOUND` for malformed, unknown or another owner's `petId`; archived pets are readable) → cursor (`badCursor()`).
- Every query scopes by `owner_id`, bound parameters only; never nest `db.read`/`db.write`. The timeline only reads: no `change_log` rows.
- No new packages. The API is parked: don't touch `apps/api`.
- Commits `MR-03: <imperative>`, repo git identity, no Claude attribution.
- Before done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.

## Review Focus

1. Records of all three kinds on the same date, paged with `limit: 1` → each appears exactly once across the pages, in id-descending order, never skipped at a page boundary. Test in Task 2.
2. A pet with two prescriptions in different zones, both starting the same date, at an instant when one zone has reached that date and the other hasn't → only the first is listed, and its `record.lifecycle` is never `PLANNED`. Test in Task 2.
3. `from === to` → only that day's records; a range after every record → `{ data: [], nextCursor: null }`. Test in Task 2.
4. A cursor taken from a page with `includeVoided: true` that names a voided record, then used with the default → the next page continues after that record's place. Test in Task 2.
5. Malformed queries (`kind: 'medical'`, `from: '2026-02-30'`, `includeVoided: 'yes'`, `petId: 42`, missing `petId`, `limit: 0`, `null` query) → `VALIDATION_FAILED` with field keys, never a raw SQL error; `petId: 'x'` → `NOT_FOUND`. Tests in Tasks 1 and 2.

---

### Task 1: Timeline contract and query validation

**Files:**
- Create: `apps/mobile/src/data/timeline/timeline-input.ts`
- Modify: `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`
- Test: `apps/mobile/src/data/timeline/timeline-input.test.ts`

**Interfaces:**
- Produces (in `types.ts`, exported from `index.ts`): `TimelineKind`, `TimelineEntry`, `TimelineQuery`, `TimelinePage`, exactly as the design's Contract section, with no `status` on the entry.
- Produces: `parseTimelineQuery(input: unknown): TimelineQuery & { includeVoided: boolean }` in `timeline-input.ts`. It throws one `VALIDATION_FAILED` listing every failure and leaves `limit`/`cursor` range and form to `parsePageQuery`, which it also calls so that every field error comes back together. Messages:
  - `KIND_MESSAGE = 'Choose Medical, Vaccine or Prescription.'`
  - `RANGE_MESSAGE = "The end date can't be before the start date."` (on `to`)
  - core `checkDate` error for a bad `from`/`to`
  - `INVALID` from `shape.ts` for wrong types, a missing `petId` and unknown keys (`rejectUnknown`).

- [ ] **Step 1: Write the failing tests:**
  - A valid full query round-trips, and `includeVoided` defaults to `false`.
  - `{ petId, kind: 'medical' }` → `kind: [KIND_MESSAGE]`.
  - `from: '2026-02-30'` → the `checkDate` error on `from`.
  - `from: '2026-12-07', to: '2026-12-06'` → `to: [RANGE_MESSAGE]`. `from === to` passes.
  - `includeVoided: 'yes'` → `INVALID`.
  - `petId: 42` and a missing `petId` → `petId: [INVALID]`.
  - `petId: 'x'` passes the parse (it becomes `NOT_FOUND` in Task 2).
  - `null`, an array, and `{ petId, extra: 1 }` → `VALIDATION_FAILED`.
  - `limit: 0` together with `kind: 'X'` → both `limit` and `kind` in one error.
- [ ] **Step 2: Run** `pnpm --filter mobile test -- timeline-input` and check that the tests FAIL.
- [ ] **Step 3: Implement** the types and `parseTimelineQuery`, following `care-due-input.ts` and `parsePageQuery`.
- [ ] **Step 4: Run** `pnpm --filter mobile test -- timeline-input && pnpm --filter mobile typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `MR-03: Add the timeline contract and query checks`.

### Task 2: The timeline list

**Files:**
- Create: `apps/mobile/src/data/timeline/timeline-repository.ts`
- Modify:
  - `apps/mobile/src/data/medical/medical-repository.ts`, `vaccines/vaccine-repository.ts`, `prescriptions/prescription-repository.ts` (export a by-ids reader each)
  - `apps/mobile/src/data/open.ts` (`PawCareData.timeline`)
  - `apps/mobile/src/data/testing/test-data.ts` (`timeline`)
  - `apps/mobile/src/data/index.ts`
- Test: `apps/mobile/src/data/timeline/timeline-repository.test.ts`

**Interfaces:**
- Consumes: Task 1's types and `parseTimelineQuery`; `readOwnedPetId`, `ownerToday` (`care-records/care-record.ts`); `parsePageQuery`, `badCursor`; `localDate`.
- Produces:
  - `TimelineRepository.list(query: TimelineQuery): Promise<TimelinePage>` and `createTimelineRepository(db: Database, deps: DataDeps, ownerId: string): TimelineRepository`.
  - By-ids readers that use the module's own `SELECT_*` and mapper with `r.owner_id = ? AND r.id IN (…)`, and return a `Map` keyed by id:
    - `readMedicalEvents(c: SqlConnection, ownerId: string, ids: string[]): Promise<Map<string, MedicalEvent>>`
    - `readVaccinations(c: SqlConnection, ownerId: string, ids: string[], today: string): Promise<Map<string, Vaccination>>`
    - `readPrescriptions(c: SqlConnection, ownerId: string, ids: string[], now: Date): Promise<Map<string, Prescription>>`
  - Each kind's `get` keeps its behaviour. Refactoring `get` onto its reader is allowed, not required.
  - `medical.listForPet`'s doc comment drops "MR-03 may replace this with the timeline".

- [ ] **Step 1: Write the failing tests.**
  - **Setup:**
    - `openReadyTestData({ now: new Date('2026-12-07T02:00:00.000Z') })`: owner in Manila, 10:00 on 7 Dec.
    - Pet "Mochi".
    - Medical "Annual check" on `2026-11-20`.
    - Vaccine "Rabies" given `2026-11-25`, `nextDueOn '2027-11-25'`.
    - Prescription "Apoquel" `startsOn '2026-12-01'`, `FIXED_DAILY` `['08:00']`.
    - Void through SQL: `UPDATE care_records SET status = 'VOIDED', void_reason = 'Wrong pet', voided_at = ? WHERE id = ?`.
  - **AC1:** the list is `[Apoquel 2026-12-01 PRESCRIPTION, Rabies 2026-11-25 VACCINE, Annual check 2026-11-20 MEDICAL]`, each with `id`, `petId`, `date` and `title`, and with `record` deep-equal to `medical.get` / `vaccines.get` / `prescriptions.get` for that id.
  - **AC2:**
    - `kind` for each kind gives only that kind.
    - `from: '2026-11-25'` gives Apoquel and Rabies. `to: '2026-11-25'` gives Rabies and Annual check. Both set to `'2026-11-25'` gives Rabies only.
    - `from: '2027-01-01'` gives `{ data: [], nextCursor: null }`.
    - A second pet's records are absent.
    - A pet with no records gives an empty page.
  - **AC3:**
    - Voiding the vaccine removes it by default. With `includeVoided` it appears once, with `record.status: 'VOIDED'` and `record.voidReason: 'Wrong pet'`.
    - `prescriptions.stop` gives one Apoquel entry, still at `2026-12-01`, with `record.lifecycle: 'STOPPED'`.
    - An `endsOn '2026-12-03'` prescription shows `ENDED`.
  - **Started prescriptions:**
    - `startsOn '2026-12-08'` is absent. It stays absent with `includeVoided` after being voided.
    - `startsOn '2026-12-07'` (Manila) is present.
    - A prescription with `startsOn '2026-12-07'` pinned to `America/Los_Angeles` (SQL `time_zone`, `follows_owner_zone = 0`; still 6 Dec there) is absent. At `now` `2026-12-07T08:00:00.000Z` (00:00 on 7 Dec in Los Angeles) it is present with `lifecycle: 'ACTIVE'`. Use a second repository built with `createTimelineRepository(data.db, { ...data.deps, now: () => new Date(...) }, data.ownerId)`.
  - **Order and paging:**
    - A medical event, a vaccine and a prescription all dated `2026-12-02` list in id-descending order.
    - Walking with `limit: 1` returns every entry exactly once, and the last page has `nextCursor: null`.
    - The default limit is 20: 21 medical events give 20 entries and a cursor. `limit: 100` works.
    - A record added after page 1, dated above the cursor, does not appear on page 2, and nothing repeats.
    - A cursor naming a voided record, taken with `includeVoided: true`, continues after its place when used without it.
    - A cursor that is another pet's record id, or an unknown UUID → `VALIDATION_FAILED` on `cursor`.
  - **Pets:**
    - An archived pet (SQL `archived_at`) still returns its history.
    - Another owner's pet (`addOtherOwnerPet`), an unknown UUID, or `petId: 'x'` → `NOT_FOUND`.
    - An unknown `petId` with an unknown-UUID cursor → `NOT_FOUND`.
- [ ] **Step 2: Run** `pnpm --filter mobile test -- timeline-repository` and check that the tests FAIL.
- [ ] **Step 3: Implement** `createTimelineRepository`. Do it all in one `db.read`:
  1. Parse the query and check the pet.
  2. Resolve the cursor: `SELECT occurrence_date, id FROM care_records WHERE owner_id = ? AND pet_id = ? AND id = ? AND kind IN ('MEDICAL','VACCINE','PRESCRIPTION')`.
  3. Read `SELECT DISTINCT time_zone FROM prescriptions WHERE owner_id = ? AND pet_id = ?`, and build a JSON object of `zone → localDate(zone, now)`.
  4. Run the page query over `care_records r LEFT JOIN prescriptions p ON p.owner_id = r.owner_id AND p.record_id = r.id`, with:
     - `r.kind IN (…)` or the single `kind`;
     - `(? = 1 OR r.status = 'ACTIVE')`;
     - optional `r.occurrence_date >= ?` and `<= ?`;
     - `(r.kind <> 'PRESCRIPTION' OR r.occurrence_date <= (SELECT value FROM json_each(?) WHERE key = p.time_zone))`;
     - the keyset `(r.occurrence_date, r.id) < (?, ?)`, `ORDER BY r.occurrence_date DESC, r.id DESC`, `LIMIT limit + 1`.
  5. Group the page's ids by kind and read them with the three readers (vaccines with `ownerToday`).
  6. Map the entries in page order. `title` is `record.title`, `record.vaccineName` or `record.medicationName`.

  Then wire the repository into `open.ts`, `test-data.ts` and `index.ts`.
- [ ] **Step 4: Run** `pnpm --filter mobile test && pnpm --filter mobile typecheck`. Expected: PASS, with the existing medical, vaccine and prescription tests unchanged.
- [ ] **Step 5: Commit** `MR-03: Add the health timeline list`.

### Task 3: Docs, backlog and full verification

**Files:**
- Modify: `docs/decisions.md`, `docs/backlog.csv`, `apps/mobile/AGENTS.md`, the design doc (only if a ruling changed something)

- [ ] **Step 1: Decisions** (7 Dec 2026). Record:
  - Unstarted prescriptions stay off the timeline, voided ones too (chosen by the user).
  - One type filter at a time.
  - A prescription is placed by its start date only; stopping or ending it updates its one entry.
  - Entries carry the full record, and status lives on it.
  - The cursor is a position, not bound to the filters.
  - Same-day entries order newest-entered first (UUIDv7 id).
  - Appointments stay in `MR-03-AP`.
  - Anything that changes a record's date must update `care_records.occurrence_date` in the same write.
  - Any ruling made while building.
- [ ] **Step 2: Backlog:** move MR-03 to In Review, and add
  `MR-03-APP,Health timeline screen on the phone data layer,Task,MR,High,Proposed,MR-03 LOCAL-01,docs/spec/epics/MR.md`.
- [ ] **Step 3: AGENTS.md:** add an MR-03 bullet covering:
  - `timeline.list({ petId, kind?, from?, to?, includeVoided?, limit?, cursor? })` and what entries carry (open the detail with `kind` + `id`).
  - Order, paging and the error order. A stale cursor means re-reading from the first page, and so does changing a filter.
  - Unstarted prescriptions are hidden.
  - Record date changes must update `care_records.occurrence_date`.
  - Watch `['care_records', 'medical_events', 'vaccinations', 'vaccine_due_items', 'prescriptions', 'prescription_times', 'pets', 'owners']`, and re-read on focus.
- [ ] **Step 4: Run** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`. Expected: all pass. If e2e can't run (no Postgres), say so rather than skipping it silently.
- [ ] **Step 5: Commit** `MR-03: Record the decisions and update the backlog`, then run the `spec-reviewer` agent against MR-03 and `/spec-check MR-03`.

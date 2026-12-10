# VC-02-EDIT Correct or Void a Prescription Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `prescriptions.update` and `prescriptions.void` correct or void a prescription with the
version check; undoing a Stop brings back the doses it cancelled; `prescriptions.listForPet` gains
`includeVoided`.

**Architecture:** MR-04's pattern on the prescription repository, as VC-01-EDIT did:
`readEditableCareRecord(…, 'PRESCRIPTION')` → voided / stale `CONFLICT` → field rules →
logged-dose and stop rules → before-birth warning → writes plus `change_log`, all in one
`db.write`. Future doses and reminders follow by themselves: the reminder runner reconciles after
writes to `care_records`, `prescriptions` and `prescription_times`, and `generateDoses` rebuilds
future doses from a bumped `schedule_version`. The only dose write is undoing a Stop, which
re-validates past cancelled rows at instants the corrected schedule has. No migration, no
`@pawcare/core` change.

**Tech Stack:** TypeScript, SQLite (expo-sqlite / in-memory test driver), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-vc-02-edit-correct-void-prescription-design.md`
(approved 10 Dec 2026); story notes in `docs/spec/epics/MR.md` (MR-04) and `docs/spec/epics/VC.md`
(VC-02, VC-03).

## Global Constraints

- Error order for `update` and `void`: shape `VALIDATION_FAILED` → `NOT_FOUND` (malformed,
  unknown, another owner's, archived pet) → voided `CONFLICT` → stale `CONFLICT` (both with
  `details.current`) → field rules → logged-dose and stop rules (`VALIDATION_FAILED`) →
  `CONFIRMATION_REQUIRED` (before birth).
- Exact copy (constants in `prescription-repository.ts`):
  - `CONFLICT_MESSAGE` stays `'This prescription was changed elsewhere. Review the latest version and try again.'`
  - `VOIDED_MESSAGE = "This prescription was voided and can't be changed."`
  - `START_AFTER_END = "The start date can't be after the end date."` (on `startsOn`, when only the start moved)
  - `LOGGED_BEFORE = 'A dose was already logged before this date. Choose an earlier start date.'` (on `startsOn`)
  - `LOGGED_AFTER = 'A dose was already logged after this date. Choose a later end date.'` (on `endsOn`)
  - `STOPPED_BEFORE = 'The treatment was stopped before this date. Choose an earlier start date, or undo the stop.'` (on `startsOn`)
  - Core's messages are reused unchanged: `checkEndDate` ("The end date can't be before the start
    date."), `checkDailyTimes`, the name / instructions / prescriber normalizers, and
    `normalizeVoidReason` ("Enter a reason of 1–500 characters.").
- `change_log` actions: `prescription.updated` (changed contract field names in this order:
  `medicationName`, `doseInstructions`, `prescriberName`, `startsOn`, `endsOn`, `scheduleMode`,
  `dailyTimes`, `stoppedAt`, then `scheduleVersion` when bumped) and `prescription.voided`
  (`['status', 'voidReason']`). Field names only. Restored doses write no `change_log` row.
- `schedule_version + 1` when `startsOn`, `endsOn`, `scheduleMode`, `dailyTimes` or `stoppedAt`
  changes; text fields alone never bump it.
- `startsOn` is written to `care_records.occurrence_date` in the same write.
- A correction or void never invalidates, moves or inserts a dose at or before now, and never
  touches a logged dose. Only undoing a Stop clears `invalidated_at`, on past rows only.
- Commits: `VC-02-EDIT: <imperative summary>`, repo git identity, no Claude trailers.
- Run mobile tests from `apps/mobile` with `pnpm exec vitest run <pattern>`. Fixture clock as
  `prescription-stop.test.ts`: owner zone Asia/Manila (UTC+8), `FIRST_PASS =
  '2026-12-03T02:00:00.000Z'`, `NOW = '2026-12-05T02:00:00.000Z'`; doses at 08:00 and 20:00 Manila
  are `00:00Z` and `12:00Z`.

## Review Focus

1. Undoing a Stop and then running the reminder pass: no two valid doses at one instant, and a
   restored past dose produces no reminder — Task 3 test "restored doses don't alert and don't
   duplicate".
2. A logged dose near midnight: the course check uses the dose's date in the prescription's zone,
   not its UTC date — Task 2 test "compares logged doses in the prescription's zone".
3. Two cancelled rows at one instant (different schedule versions): only one comes back, the
   newest — Task 3 test "restores one dose per instant, the newest version".
4. Switching a daily schedule to As needed: times cleared without being sent, future doses gone
   after the pass, past unlogged doses still listed and loggable — Task 2 test "switching to As
   needed clears the times".
5. Voiding a stopped prescription with a pending reminder: allowed, reminders cancelled by the
   pass, logging refused — Task 1 test "voids a stopped prescription and its reminders end".

---

### Task 1: Void a prescription, list voided

**Files:**

- Modify: `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`
- Modify: `apps/mobile/src/data/prescriptions/prescription-input.ts`
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`
- Create: `apps/mobile/src/data/prescriptions/prescription-void.test.ts`

**Interfaces:**

- Consumes: `readEditableCareRecord`, `voidCareRecord` (`care-records/care-record.ts`);
  `parseVoidableListQuery` (`paging.ts`); `checkIdAndVersion` (`medical/medical-input.ts`).
- Produces:
  - In `types.ts`, exported from `index.ts`: `interface VoidPrescriptionInput { id: string;
    version: number; reason: string }` and `interface UpdatePrescriptionInput { id: string;
    version: number; medicationName?: string; doseInstructions?: string; prescriberName?: string |
    null; startsOn?: string; endsOn?: string | null; scheduleMode?: ScheduleMode; dailyTimes?:
    string[]; stoppedAt?: null; confirmBeforeBirth?: boolean }` (implemented in Tasks 2–3).
  - `parseVoidPrescriptionInput(input: unknown): VoidPrescriptionInput` in `prescription-input.ts`,
    as `parseVoidVaccinationInput`.
  - In `prescription-repository.ts`, inside the factory: `readForChange(c, id, version):
    Promise<{ row: PrescriptionRow; current: Prescription }>`: `NOT_FOUND` when
    `readEditableCareRecord` finds nothing, voided → `conflict(VOIDED_MESSAGE, current)`, stale →
    `conflict(CONFLICT_MESSAGE, current)`. `PrescriptionRow` gains `schedule_version`.
  - `PrescriptionRepository.void(input: VoidPrescriptionInput): Promise<Prescription>`;
    `listForPet(petId, query?: { limit?: number; cursor?: string; includeVoided?: boolean })`.

- [ ] **Step 1: Write the failing tests** in `prescription-void.test.ts` (setup copied from
  `prescription-stop.test.ts`: Mochi, Apoquel daily 08:00 and 20:00 from `2026-12-01`, seeded at
  `FIRST_PASS`, actions at `NOW`):
  - "voids with a reason": `void({ id, version: 1, reason: ' Wrong pet ' })` → `status:
    'VOIDED'`, `voidReason: 'Wrong pet'`, `voidedAt`/`updatedAt` = `NOW`, `version: 2`; `get`
    returns the same; one `prescription.voided` log row, fields `["status","voidReason"]`,
    `entity_version` 2.
  - "its future doses and reminders end, past and logged doses stay": log the `2026-12-04T00:00Z`
    dose, void, `reminders(NOW).reconcile()` → every dose after `NOW` has `invalidated_at` set;
    doses at or before `NOW` keep theirs; `reminders.upcoming(50)` has none for it;
    `doses.listForPrescription` still returns the logged dose; `doses.log` on an unlogged past dose
    → `VALIDATION_FAILED` on `doseId` (`'This treatment was voided.'`); `careDue.list()` has no row
    for it.
  - "voids a stopped prescription and its reminders end": stop, reconcile, void with the new
    version → `status: 'VOIDED'`, `lifecycle: 'STOPPED'`; reconcile → no pending reminder for it.
  - "refuses a reason that is empty or over 500 characters": `'  '` and `'x'.repeat(501)` →
    `{ reason: ['Enter a reason of 1–500 characters.'] }`; `care_records` and `change_log`
    unchanged.
  - "refuses a voided or stale prescription with the current record": second void → `CONFLICT`,
    `VOIDED_MESSAGE`, `details.current.status === 'VOIDED'`; stale version on an Active one →
    `CONFLICT_MESSAGE`.
  - "hides another owner's, unknown, malformed and archived-pet prescriptions": all `NOT_FOUND`
    (`addOtherOwnerPet` plus a raw insert; archive with a raw `UPDATE pets SET archived_at = ?`).
  - "refuses a bad shape": missing `reason` → `REQUIRED`; `reason: 5` → `INVALID`; extra key →
    `NOT_ALLOWED`; missing version → `VERSION`.
  - "lists voided prescriptions only when asked": `listForPet(petId)` omits it; `{ includeVoided:
    true }` includes it in the usual order; `{ includeVoided: 'yes' }` → `VALIDATION_FAILED` on
    `includeVoided`; a voided prescription works as a cursor.

- [ ] **Step 2: Run to verify they fail.** Run: `pnpm exec vitest run prescription-void`.
  Expected: FAIL (`void` is not a function; `includeVoided` ignored).

- [ ] **Step 3: Implement.** Types and exports, the parser, `readForChange`, `void` (write tables
  `['care_records', 'change_log']`; `normalizeVoidReason`; `voidCareRecord`, `0` changes →
  `CONFLICT`; log; return the re-read record) and `listForPet`'s `includeVoided` via
  `parseVoidableListQuery` (`(? = 1 OR r.status = 'ACTIVE')`). Update the interface doc comments.

- [ ] **Step 4: Run to verify they pass.** Run: `pnpm exec vitest run prescription dose care-due`.
  Expected: PASS, existing tests included.

- [ ] **Step 5: Commit.** `git add apps/mobile/src/data && git commit -m "VC-02-EDIT: Void a
  prescription and list voided ones"`

### Task 2: Correct a prescription's fields and schedule

**Files:**

- Modify: `apps/mobile/src/data/prescriptions/prescription-input.ts`
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`
- Create: `apps/mobile/src/data/prescriptions/prescription-update.test.ts`

**Interfaces:**

- Consumes: Task 1's `UpdatePrescriptionInput`, `readForChange`.
- Produces:
  - `parseUpdatePrescriptionInput(input: unknown): UpdatePrescriptionInput`: allowed keys `id`,
    `version`, every create key except `petId`, and `stoppedAt`. `medicationName`,
    `doseInstructions`, `startsOn` strings; `scheduleMode` one of `SCHEDULE_MODES`;
    `prescriberName`, `endsOn` string or `null`; `dailyTimes` string array; `stoppedAt` only
    `null`; `confirmBeforeBirth` boolean. Anything else → `INVALID`.
  - `PrescriptionRepository.update(input: UpdatePrescriptionInput): Promise<Prescription>`;
    `stoppedAt` is handled in Task 3 (this task treats it as unsent).
  - `mergePrescriptionUpdate(current: Prescription, dto: UpdatePrescriptionInput): { next:
    PrescriptionFields; fields: string[]; scheduleChanged: boolean }` (module function; throws one
    `VALIDATION_FAILED` for all field-rule failures). `fields` lists changed contract names in the
    Global Constraints order; `dailyTimes` compares the sorted sets.
  - `readLoggedDoseDates(c, ownerId, prescriptionId, timeZone): Promise<{ first: string; last:
    string } | null>`: local dates (`localDate(timeZone, new Date(scheduled_at_utc))`) of the
    earliest and latest logged doses, any validity, any schedule version.

- [ ] **Step 1: Write the failing tests** in `prescription-update.test.ts` (same setup as Task 1;
  Mochi born `2019-03-14`; prescriber `Dr Reyes`):
  - "corrects the text fields without touching the schedule": name `Apoquel 5.4 mg`, instructions
    `Half a tablet`, prescriber `null` → shown, `version: 2`, `updatedAt` = `NOW`;
    `schedule_version` still 1; log fields `["medicationName","doseInstructions","prescriberName"]`.
  - "a blank prescriber clears it": `prescriberName: '  '` → `null`.
  - "changes the dates and times and the pass follows": `startsOn: '2026-11-30'`, `endsOn:
    '2026-12-10'`, `dailyTimes: ['09:00']` → record shows them; `schedule_version` 2;
    `care_records.occurrence_date` `2026-11-30`; log fields
    `["startsOn","endsOn","dailyTimes","scheduleVersion"]`; after `reminders(NOW).reconcile()` the
    valid doses after `NOW` are exactly 01:00Z from `2026-12-06` to `2026-12-10` (09:00 on 5 Dec
    is `2026-12-05T01:00Z`, before `NOW`, so it isn't created); doses at or
    before `NOW` are unchanged (Review Focus: past doses stay).
  - "returns the record unchanged when nothing changed": same values, `dailyTimes` sent as
    `['20:00', '08:00']` → equal to the record, no log row, `schedule_version` 1; with a stale
    version → `CONFLICT`.
  - "keeps fields not sent": only `doseInstructions` sent → the rest unchanged.
  - "applies the field rules together": empty name, instructions of 2,001 characters, `dailyTimes:
    ['08:00', '08:00']` → one `VALIDATION_FAILED` with `medicationName`, `doseInstructions`,
    `dailyTimes`.
  - "checks the dates against each other": `endsOn: '2026-11-30'` → `checkEndDate`'s message on
    `endsOn`; on one with end `2026-12-10`, `startsOn: '2026-12-11'` alone → `{ startsOn:
    [START_AFTER_END] }`.
  - "refuses dates that leave a logged dose outside": log the `2026-12-04T12:00Z` dose (20:00 on
    4 Dec); `startsOn: '2026-12-05'` → `{ startsOn: [LOGGED_BEFORE] }`; `endsOn: '2026-12-03'` →
    `{ endsOn: [LOGGED_AFTER] }`; `startsOn: '2026-12-04'` and `endsOn: '2026-12-04'` are saved.
  - "compares logged doses in the prescription's zone": a prescription with `dailyTimes:
    ['07:00']`; log the dose at 07:00 on 4 Dec Manila (`2026-12-03T23:00:00.000Z`); `endsOn:
    '2026-12-03'` → `LOGGED_AFTER` (its UTC date is 3 Dec, its local date 4 Dec).
  - "switching to As needed clears the times": `scheduleMode: 'AS_NEEDED'` alone → `dailyTimes:
    []`, no `prescription_times` rows; after reconcile no valid dose after `NOW`; a past unlogged
    dose is still in `doses.listForPrescription` and `doses.log` on it succeeds.
  - "switching to a daily schedule needs times": an As needed prescription, `scheduleMode:
    'FIXED_DAILY'` alone → `VALIDATION_FAILED` on `dailyTimes`; with `dailyTimes: ['08:00']` →
    saved and doses appear after reconcile.
  - "warns about a start before birth only when the start changes": `startsOn: '2019-01-01'` →
    `CONFIRMATION_REQUIRED` on `startsOn`; with `confirmBeforeBirth: true` → saved; a later
    instructions-only edit → saved with no warning.
  - "corrects an Ended prescription": `endsOn: '2026-12-03'` (no logs) → `lifecycle: 'ENDED'`;
    then `endsOn: '2026-12-20'` → `ACTIVE`.
  - "refuses a voided, stale, unknown or archived-pet prescription": as Task 1, for `update`.
  - "refuses a bad shape": `petId` → `NOT_ALLOWED`; `medicationName: null` → `INVALID`;
    `scheduleMode: 'WEEKLY'` → `INVALID`; `stoppedAt: '2026-12-01T00:00:00.000Z'` → `INVALID`;
    `dailyTimes: '08:00'` → `INVALID`.

- [ ] **Step 2: Run to verify they fail.** Run: `pnpm exec vitest run prescription-update`.
  Expected: FAIL (`update` is not a function).

- [ ] **Step 3: Implement.** The parser; `mergePrescriptionUpdate` (rules on the merged record:
  end vs start checked when either changes, keyed `endsOn` if sent else `startsOn` with
  `START_AFTER_END`; `checkDailyTimes` with the merged mode, times cleared when the mode leaves
  `FIXED_DAILY` and `dailyTimes` isn't sent); then the logged-dose rule (only for a changed date);
  then `beforeBirthWarning` when `startsOn` changed. Write tables `['care_records',
  'prescriptions', 'prescription_times', 'dose_occurrences', 'change_log']`. Writes:
  `UPDATE care_records SET occurrence_date, version + 1, updated_at WHERE … AND version = ? AND
  status = 'ACTIVE'` (`0` changes → `CONFLICT`); `UPDATE prescriptions` (fields, and
  `schedule_version + 1` when `scheduleChanged`); delete removed and insert added
  `prescription_times`; log. Update the interface doc comments.

- [ ] **Step 4: Run to verify they pass.** Run: `pnpm exec vitest run prescription dose care-due
  timeline reminders`. Expected: PASS.

- [ ] **Step 5: Commit.** `git add apps/mobile/src/data && git commit -m "VC-02-EDIT: Correct a
  prescription's fields and schedule"`

### Task 3: Undo a Stop and bring back its doses; docs

**Files:**

- Modify: `apps/mobile/src/data/reminders/dose-generator.ts`
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`
- Create: `apps/mobile/src/data/prescriptions/prescription-unstop.test.ts`
- Modify: `apps/mobile/AGENTS.md`, `docs/decisions.md`, `docs/backlog.csv`

**Interfaces:**

- Consumes: Task 2's `update`, `mergePrescriptionUpdate`.
- Produces:
  - `scheduledInstantsBetween(rx: Pick<EligiblePrescription, 'timeZone' | 'startsOn' | 'endsOn' |
    'dailyTimes'>, from: string, to: string): string[]` exported from `dose-generator.ts`: sorted,
    distinct instants with `from <= instant <= to`, resolved as `desiredInstants` does.
    `desiredInstants` is rewritten on top of it (`> now` filter) with unchanged behaviour.
  - `restoreStoppedDoses(c, ownerId, prescriptionId, schedule, stoppedAt, now): Promise<void>` in
    `prescription-repository.ts`: for each instant of `scheduledInstantsBetween(schedule,
    stoppedAt, now)` with no valid row, `UPDATE dose_occurrences SET invalidated_at = NULL` on the
    unlogged, invalidated row of this prescription at that instant with the highest
    `schedule_version`. Inserts nothing. Not called when the merged mode isn't `FIXED_DAILY`.

- [ ] **Step 1: Write the failing tests** in `prescription-unstop.test.ts` (Task 1 setup; stop
  with `stopper(NOW).stop({ id, version, at: { date: '2026-12-04', time: '09:00' } })`, so
  `stopped_at = 2026-12-04T01:00:00.000Z`):
  - "undoes a Stop and brings back the doses it cancelled": `update({ stoppedAt: null })` →
    `stoppedAt: null`, `lifecycle: 'ACTIVE'`, `version` +1, `schedule_version` 3, log fields
    `["stoppedAt","scheduleVersion"]`; doses `2026-12-04T12:00Z` and `2026-12-05T00:00Z` are
    valid again; the `2026-12-04T00:00Z` dose (before the stop) is untouched; after
    `reminders(NOW).reconcile()`, future doses exist with `schedule_version` 3.
  - "restores the dose at exactly the stop time": stop at `{ date: '2026-12-04', time: '20:00' }`
    (`2026-12-04T12:00Z`), undo → that dose is valid.
  - "restores only doses at the corrected times and invents none": undo with `dailyTimes:
    ['09:00', '20:00']` → `2026-12-04T12:00Z` valid; `2026-12-05T00:00Z` stays invalidated; no row
    at `2026-12-05T01:00Z` (09:00 on 5 Dec) and the dose count is unchanged.
  - "restored doses don't alert and don't duplicate": undo, reconcile at `NOW` → no pending
    reminder whose dose is a restored one; for every instant at most one valid dose (query
    `GROUP BY scheduled_at_utc HAVING count(*) > 1` is empty); `careDue.list()` shows the
    prescription's overdue doses.
  - "restores one dose per instant, the newest version": before undoing, insert by raw SQL a second
    invalidated, unlogged row at `2026-12-04T12:00Z` with `schedule_version` 2 → after undo only
    that row is valid, the version-1 row stays invalidated.
  - "undoing the Stop of an As needed correction restores nothing": undo with `scheduleMode:
    'AS_NEEDED'` → no dose re-validated.
  - "stoppedAt null on a prescription that isn't stopped is no change": returns it, no log.
  - "keeps a stopped prescription's start before its stop": stopped, `startsOn: '2026-12-05'` →
    `{ startsOn: [STOPPED_BEFORE] }`; with `stoppedAt: null` in the same call → saved.
  - "refuses an undo with a stale version": `CONFLICT`, nothing restored.

- [ ] **Step 2: Run to verify they fail.** Run: `pnpm exec vitest run prescription-unstop`.
  Expected: FAIL (`stoppedAt` ignored; `STOPPED_BEFORE` not raised).

- [ ] **Step 3: Implement.** `scheduledInstantsBetween` and the `desiredInstants` rewrite;
  `stoppedAt: null` in the merge (a change only when stopped; counts as a schedule change); the
  `STOPPED_BEFORE` rule when the merged record stays stopped and `startsOn` changes (00:00 of the
  new start in the zone, via `resolveLocalTime`, after `stopped_at`); in the write, clear
  `stopped_at`, then `restoreStoppedDoses` with the merged schedule, `deps.now()` read once.

- [ ] **Step 4: Run to verify they pass.** Run: `pnpm exec vitest run prescription dose reminders
  care-due`. Expected: PASS, `dose-generator.test.ts` included.

- [ ] **Step 5: Docs.** `apps/mobile/AGENTS.md`: a `prescriptions.update` / `void` /
  `includeVoided` bullet after the VC-03 bullet (undo stop restores, logged-dose course rule,
  past doses stay, no reminder code). `docs/decisions.md`: a 2026-12-10 VC-02-EDIT entry after the
  VC-01-EDIT one (the user's three choices and approach A, our calls from the design).
  `docs/backlog.csv`: add `VC-02-EDIT-APP,Prescription edit, void and undo-stop screens on the
  phone data layer,Task,VC,High,Proposed,VC-02-EDIT LOCAL-01,docs/spec/epics/VC.md` after the
  VC-02-EDIT row.

- [ ] **Step 6: Full check.** Run from the repo root: `pnpm format:check && pnpm lint && pnpm
  typecheck && pnpm build && pnpm test`, then `docker compose exec -T api pnpm --filter api
  test:e2e`. Expected: all pass.

- [ ] **Step 7: Commit.** `git add apps/mobile docs && git commit -m "VC-02-EDIT: Undo a Stop and
  bring back the doses it cancelled"`

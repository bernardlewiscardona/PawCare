# VC-03 Log a Dose and Stop a Prescription Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner mark a scheduled dose Taken or Skipped (once, correctable, audited) and stop an Active prescription at a time no later than now, cancelling its unlogged doses after that time and their reminders.

**Architecture:** Shared rules (Stopped lifecycle, note, stop time) in `@pawcare/core`. Migration 0009 adds `dose_logs` and lets `change_log` take `dose_log` entries. `prescriptions.stop` writes `stopped_at` and invalidates unlogged doses after it; a new `src/data/doses` repository lists, logs and corrects doses. Reminders follow from the data: the reminder pass skips stopped prescriptions and logged doses, and re-runs when `dose_logs` changes.

**Tech Stack:** TypeScript, expo-sqlite / `node:sqlite` in tests, Vitest, `@pawcare/core` (`localDate`, `resolveLocalTime`, `prescriptionLifecycle`).

**Spec:** `docs/superpowers/specs/2026-12-05-vc-03-log-dose-stop-design.md` (approved 5 Dec 2026). Background: `docs/superpowers/specs/2026-12-05-rm-02-rx-dose-reminders-design.md`, `docs/spec/epics/VC.md` (VC-03).

## Global Constraints

- The dose log is a checklist of existing dose records: As needed, Manual and unrecorded doses can't be logged.
- Statuses `TAKEN` | `SKIPPED`; note trimmed, blank → `null`, ≤ 500 code points ("Enter a note of up to 500 characters.").
- A log is never removed or cleared back to "not logged"; nothing in this ticket deletes a row.
- No code path writes `dose_logs` except `doses.log` and `doses.correct`. Reminders never log, and logging never touches stock.
- Stop invalidates every **unlogged** valid dose with `scheduled_at_utc >= stopped_at`, past and future. A logged dose is never invalidated, by Stop or by the generator.
- Every change to a prescription's dates/schedule bumps `schedule_version` (RM-02-RX contract); Stop also bumps the care record `version`.
- "Today" for a dose is the local date in the **prescription's** `time_zone`, never the owner's or UTC.
- `change_log` rows carry field names only (never status values or note text). Every query scopes by `owner_id`; bound parameters only; never nest `db.read`/`db.write`.
- Inaccessible (unknown, malformed, another owner's, archived pet) → `NOT_FOUND`, leaking nothing.
- Lists: newest first with ID tiebreak, page 20 / max 100 (`parsePageQuery`).
- Migrations are append-only; `LATEST_VERSION` becomes 9. The API is parked: don't touch `apps/api`.
- No new packages. After editing core, run `pnpm --filter @pawcare/core build` before mobile tests.
- Commits `VC-03: <imperative>`, repo git identity, no Claude attribution.
- Before done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.

## Review Focus

1. Two prescriptions for one pet with the same daily times → logging one's dose cancels only that dose's reminder; the other's stays pending. Test in Task 5.
2. A stop time at 00:00 on `starts_on`, before any dose → every unlogged dose invalidated, lifecycle `STOPPED`, nothing left to log. Test in Task 3.
3. A prescription whose end date is today (lifecycle still Active) can be stopped; one whose end date was yesterday (Ended) can't. Test in Task 3.
4. Malformed input (non-UUID ids, unknown keys, wrong types, `time` `"25:00"`, a date like `2026-13-01`) → `NOT_FOUND` for ids, field errors for the rest, never a raw SQL error. Tests in Tasks 3 and 4.
5. A prescription pinned to a zone other than the owner's (`follows_owner_zone = 0`) → "today" for logging and the stop time are read in the prescription's zone. Tests in Tasks 3 and 4.

---

### Task 1: Core rules — Stopped lifecycle, dose note, stop time

**Files:**
- Modify: `packages/core/src/prescription-rules.ts`, `packages/core/src/zone-time.ts`, `packages/core/src/index.ts`
- Test: `packages/core/src/prescription-rules.spec.ts`, `packages/core/src/zone-time.spec.ts`

**Interfaces:**
- Produces:
  - `type PrescriptionLifecycle = 'PLANNED' | 'ACTIVE' | 'ENDED' | 'STOPPED'`
  - `prescriptionLifecycle(dates: { startsOn: string; endsOn: string | null; stoppedAt?: string | null }, today: string): PrescriptionLifecycle`: `STOPPED` whenever `stoppedAt` is set, ahead of the rest
  - `type DoseLogStatus = 'TAKEN' | 'SKIPPED'`; `DOSE_LOG_STATUSES: readonly DoseLogStatus[]`
  - `normalizeDoseNote(value: string): string | null | RuleError`
  - `resolveLocalTime(...)` result gains `later?: string`: the second instant when `adjustment === 'repeated'`
  - `type StopTimeInput = { date: string; time: string; repeated?: 'EARLIER' | 'LATER' }`
  - `checkStopTime(at: StopTimeInput, zone: string, startsOn: string, now: Date): string | RuleError`, returning the ISO UTC instant (milliseconds)

- [ ] **Step 1: Write the failing tests.**
  - `prescriptionLifecycle`: `stoppedAt` set → `STOPPED` even when the dates say Planned, Active or Ended; `stoppedAt: null` or omitted → the existing results unchanged.
  - `normalizeDoseNote`: `'  ok  '` → `'ok'`; `'   '` → `null`; 500 × `'a'` passes; 501 → `{ error: 'Enter a note of up to 500 characters.' }`; an emoji counts as one code point.
  - `resolveLocalTime('2026-11-01', '01:30', 'America/New_York')` → `adjustment 'repeated'`, `instant '2026-11-01T05:30:00.000Z'`, `later '2026-11-01T06:30:00.000Z'`; a normal time has no `later`.
  - `checkStopTime` (now `2026-12-05T02:00:00Z`, zone `Asia/Manila`, startsOn `2026-12-01`): `{date:'2026-12-04', time:'09:00'}` → `'2026-12-04T01:00:00.000Z'`; `{date:'2026-12-05', time:'10:00'}` (= now) passes; `10:01` → "The stop time can't be in the future."; `{date:'2026-11-30', time:'23:59'}` → "The stop time can't be before the treatment started."; `{date:'2026-12-01', time:'00:00'}` passes; `time:'25:00'` and `date:'2026-13-01'` → field errors (reuse `checkDate` / `checkDeliveryTime` messages).
  - `checkStopTime` with daylight saving (zone `America/New_York`, now `2026-11-10T00:00:00Z`, startsOn `2026-03-01`): `{date:'2026-03-08', time:'02:30'}` → "This time doesn't exist on that date because the clocks changed. Choose another time."; `{date:'2026-11-01', time:'01:30'}` → "This time happens twice on that date. Choose the earlier or the later one."; with `repeated:'EARLIER'` → `'2026-11-01T05:30:00.000Z'`, with `'LATER'` → `'2026-11-01T06:30:00.000Z'`.
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core test` and check that the new tests FAIL.
- [ ] **Step 3: Implement** the interfaces above. `later` comes from the second entry of `matches` already computed in `resolveLocalTime`. `checkStopTime` compares instants: the earliest is `resolveLocalTime(startsOn, '00:00', zone)`; "in the future" means `> now`. Export everything from `index.ts`.
- [ ] **Step 4: Run** `pnpm --filter @pawcare/core test && pnpm --filter @pawcare/core build`. Expected: PASS.
- [ ] **Step 5: Commit** `VC-03: Add the stop, note and Stopped lifecycle rules`.

### Task 2: Migration 0009 — `dose_logs` and `change_log` for dose logs

**Files:**
- Create: `apps/mobile/src/data/migrations/0009-dose-logs.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts` (register), `apps/mobile/src/data/database.ts` (`TableName` gains `'dose_logs'`), `apps/mobile/src/data/change-log.ts` (`entityType` gains `'dose_log'`)
- Test: `apps/mobile/src/data/migrations/schema-0009.test.ts`

**Interfaces:**
- Produces: table `dose_logs`, exactly the spec's SQL plus the ISO-instant CHECK on `acted_at`, `created_at` and `updated_at`. `change_log.entity_type` accepts `'owner','pet','care_record','reminder_preferences','dose_log'`.

- [ ] **Step 1: Write the failing schema tests**, following `schema-0008.test.ts` (seed through repositories, then raw inserts; create a dose row directly in `dose_occurrences`):
  - `user_version` is 9; a valid row inserts;
  - `status = 'MISSED'` fails; a 501-character note fails; `note = '  '` fails; `version = 0` fails;
  - `acted_at` of `'2026-12-05'`, `'2026-12-05T10:00:00Z'` (no milliseconds) and `'2026-02-30T10:00:00.000Z'` fail; `'2026-12-05T10:00:00.000Z'` passes;
  - a second log for the same dose fails; a dose of another owner (composite FK) fails; an unknown `actor_owner_id` fails;
  - `change_log` keeps every row written before 0009, accepts `entity_type = 'dose_log'`, and still rejects UPDATE and DELETE.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/migrations/schema-0009.test.ts`. Expected: FAIL (version 8).
- [ ] **Step 3: Implement the migration.** `dose_logs` uses the spec's SQL. For the instant CHECK use `strftime('%Y-%m-%dT%H:%M:%fZ', x) IS x` (adjust only if a test shows it wrong). Rebuild `change_log` exactly as 0005 does (`change_log_v4`, copy rows, drop, rename, recreate both append-only triggers). Header comment: mirrors DOSE_LOGS (note ≤ 500 from `dose_logs_note_check`); first instant CHECK on the phone; `prescriptions.stopped_at` is checked in the repository (no rebuild).
- [ ] **Step 4: Run** the new test and `src/data/migrations/schema.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `VC-03: Add the dose logs table`.

### Task 3: Stop a prescription

**Files:**
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`, `prescription-input.ts`, `eligibility.ts`, `apps/mobile/src/data/reminders/prescription-source.ts`, `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`
- Test: `apps/mobile/src/data/prescriptions/prescription-stop.test.ts` (new), plus additions to `apps/mobile/src/data/reminders/prescription-source.test.ts`

**Interfaces:**
- Consumes: `checkStopTime`, `StopTimeInput`, `prescriptionLifecycle` with `stoppedAt` (Task 1); `TableName` `'dose_logs'` (Task 2).
- Produces:
  - `Prescription` gains `stoppedAt: string | null`; `lifecycle` may be `'STOPPED'`.
  - `StopPrescriptionInput = { id: string; version: number; at?: StopTimeInput }`, exported from `index.ts`.
  - `PrescriptionRepository.stop(input: StopPrescriptionInput): Promise<Prescription>`.
  - `parseStopPrescriptionInput(input: unknown): StopPrescriptionInput` in `prescription-input.ts`.
  - `readEligiblePrescriptions` excludes `stopped_at IS NOT NULL`; `prescriptionSource.desired` excludes them too.

- [ ] **Step 1: Write the failing tests** (`prescription-stop.test.ts`, owner in Asia/Manila, a 08:00/20:00 daily prescription started 2026-12-01; doses made by `reminders.reconcile()` at an earlier `now`, then a later `now` for the stop; seed a log with a raw insert into `dose_logs`):
  - stop with no `at`: `stoppedAt` = now, `lifecycle 'STOPPED'`, `schedule_version` +1, record `version` +1, `updatedAt` = now, one `change_log` row (`entity_type 'care_record'`, action `prescription.stopped`, fields `["stoppedAt","scheduleVersion"]`); every future unlogged dose has `invalidated_at` = now; past doses untouched;
  - stop at yesterday 09:00: unlogged doses from yesterday 09:00 on (past and future) are invalidated, yesterday's 08:00 dose stays valid, and yesterday's 20:00 dose with a log stays valid;
  - a dose exactly at the stop time (stop at 08:00) is invalidated;
  - stop at 00:00 on `starts_on` (Review Focus 2): every unlogged dose invalidated;
  - errors: `at` in the future, before the start, in a gap, or repeated without a choice → `VALIDATION_FAILED` on `at` with the core messages; stale `version` → `CONFLICT` with `details.current` the prescription; already stopped, Planned, Ended (end date yesterday), voided → `VALIDATION_FAILED` "Only a current treatment can be stopped."; end date today → stops (Review Focus 3); archived pet, unknown id, `'not-a-uuid'`, another owner's → `NOT_FOUND`; unknown key, `version: '1'`, `at: { date: 5 }` → field errors (Review Focus 4);
  - pinned zone (Review Focus 5): a prescription with `follows_owner_zone = 0` and `time_zone 'Europe/London'` reads `at` in London time;
  - after Stop, `reminders.reconcile()` creates no doses for it, cancels its pending reminders (past-dose ones included), and `hasDailySchedule()` is false when it was the only one; `get` and `listForPet` return `stoppedAt` and `'STOPPED'`.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/prescriptions src/data/reminders`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `stop` runs one write over `['care_records', 'prescriptions', 'dose_occurrences', 'change_log']`, in the spec's order: read, check version, check lifecycle, resolve the instant, update both tables, then invalidate with `UPDATE dose_occurrences … WHERE owner_id = ? AND prescription_id = ? AND invalidated_at IS NULL AND scheduled_at_utc >= ? AND NOT EXISTS (SELECT 1 FROM dose_logs l WHERE l.owner_id = d.owner_id AND l.dose_occurrence_id = d.id)`, then `recordChange`. Add `p.stopped_at` to `SELECT_PRESCRIPTION` and pass it to `prescriptionLifecycle`. The check order matches the spec: `NOT_FOUND`, then `CONFLICT`, then lifecycle, then `at`.
- [ ] **Step 4: Run** the same command. Expected: PASS, including the existing RM-02-RX tests.
- [ ] **Step 5: Commit** `VC-03: Stop a prescription`.

### Task 4: Dose repository — list, get, log, correct

**Files:**
- Create: `apps/mobile/src/data/doses/dose-repository.ts`, `apps/mobile/src/data/doses/dose-input.ts`
- Modify: `apps/mobile/src/data/types.ts`, `index.ts`, `open.ts` (`PawCareData.doses`), `testing/test-data.ts` (`doses`)
- Test: `apps/mobile/src/data/doses/dose-repository.test.ts`

**Interfaces:**
- Consumes: `DOSE_LOG_STATUSES`, `DoseLogStatus`, `normalizeDoseNote`, `localDate` (core); `dose_logs` (Task 2); `stopped_at` (Task 3).
- Produces (types exported from `index.ts`):
  - `DoseLog { status: DoseLogStatus; note: string | null; actedAt: string; version: number; updatedAt: string }`
  - `Dose { id; prescriptionId; petId; scheduledAt; timeZone; log: DoseLog | null; actionable: boolean }`
  - `DosePage { data: Dose[]; nextCursor: string | null }`
  - `LogDoseInput { doseId: string; status: DoseLogStatus; note?: string }`
  - `CorrectDoseInput { doseId: string; version: number; status?: DoseLogStatus; note?: string | null }`
  - `DoseRepository { listForPrescription(prescriptionId, query?): Promise<DosePage>; get(doseId): Promise<Dose>; log(input: LogDoseInput): Promise<Dose>; correct(input: CorrectDoseInput): Promise<Dose> }`
  - `createDoseRepository(db: Database, deps: DataDeps, ownerId: string): DoseRepository`

- [ ] **Step 1: Write the failing tests** (Manila owner; doses made by `reminders.reconcile()` at an earlier `now`, then a repository whose `deps.now` is later):
  - **log:** Taken and Skipped each store status, `actedAt` = now, actor = owner, note; one `change_log` row (`entity_type 'dose_log'`, `entity_id` = log id, action `dose.logged`, fields `["status"]` or `["status","note"]`); the same call again returns the same log and adds no row; the same status with a different note → `CONFLICT` with `details.current` the dose; a different status → `CONFLICT`, nothing changed; blank note → `null`; 501 characters → field error on `note`.
  - **which doses:** a dose earlier today and one later today can be logged; tomorrow's → `VALIDATION_FAILED` on `doseId` "You can log this dose on its day."; an invalidated dose → `NOT_FOUND`; an Ended prescription's past dose can be logged; a voided prescription's dose → "This treatment was voided.", and its existing log can't be corrected (same message); after a Stop dated before it, an unlogged dose → "This dose is after the treatment was stopped.", while a dose logged before that Stop can still be corrected; archived pet, another owner's, `'not-a-uuid'` → `NOT_FOUND`; unknown key, `status: 'MISSED'` → field errors (Review Focus 4); for the pinned London prescription (Review Focus 5), a 23:30 London dose counts as "today" in London even though it is tomorrow in Manila.
  - **correct:** Taken → Skipped bumps `version`, sets `actedAt` and `updatedAt` to now, writes `dose.log_corrected` with only the changed field names; note only; `note: null` clears it; stale version → `CONFLICT`; nothing changed → same version, no row; an unlogged dose → `NOT_FOUND`; the repository has no method that removes a log.
  - **list and get:** newest first with ID tiebreak; limit 20 by default, 100 max, cursor works, a cursor from another prescription → bad cursor; tomorrow's and invalidated doses aren't listed; `actionable` is false for voided, archived-pet and after-stop unlogged doses, and true otherwise; archived pets' doses are still listed; `get` returns the same shape.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/doses`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** One shared reader returns the dose with `prescription_id`, `pet_id`, `time_zone`, `stopped_at`, record `status`, `pet.archived_at`, `invalidated_at` and the log. `actionable` and the write checks share one function, `doseAction(row, now): 'OK' | 'NOT_FOUND' | 'NOT_YET' | 'VOIDED' | 'AFTER_STOP'`, applying the spec's rules in that order. `log` and `correct` each run one write over `['dose_logs', 'change_log']`. Shape parsing in `dose-input.ts` follows `prescription-input.ts`. Wire `doses` into `open.ts` and `test-data.ts`.
- [ ] **Step 4: Run** the same command plus `src/data/open.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `VC-03: Log and correct a dose`.

### Task 5: Reminders and the generator follow the logs

**Files:**
- Modify: `apps/mobile/src/data/reminders/dose-generator.ts`, `prescription-source.ts`, `apps/mobile/src/lib/reminder-runner.ts` (`WATCHED_TABLES` gains `'dose_logs'`)
- Test: `apps/mobile/src/data/reminders/dose-generator.test.ts`, `prescription-source.test.ts`, `apps/mobile/src/lib/reminder-runner.test.ts`

**Interfaces:**
- Consumes: `doses.log` (Task 4).
- Produces: no new names. A logged dose is never invalidated by `generateDoses` and has no desired reminder.

- [ ] **Step 1: Write the failing tests:**
  - generator: a dose logged early today survives a zone change (still valid, same version), and the new version adds no second dose at that instant; an unlogged future dose is still replaced as before;
  - source: logging a dose cancels its `PENDING` reminder on the next pass; the dose before it keeps `expiresAt` = the logged dose's time; an `AVAILABLE` reminder for a dose logged later stays `AVAILABLE`; `checkSource` for that reminder is still available with the dose id; two prescriptions with the same times (Review Focus 1): logging one dose leaves the other prescription's reminder `PENDING`;
  - no writes: after a full `reconcile()` with due reminders, `dose_logs` is unchanged;
  - runner: a write to `dose_logs` triggers a run.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders src/lib/reminder-runner.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** In the generator's invalidation step, skip rows that have a `dose_logs` row (read the logged ids for the prescription with the existing rows query). In `prescriptionSource.desired`, select `l.id IS NOT NULL AS logged` with a `LEFT JOIN dose_logs l`, compute `expiresAt` over all rows as today, then drop logged rows from the result.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `VC-03: Let logged doses keep their place and drop their reminders`.

### Task 6: Docs, backlog and full verification

**Files:**
- Modify: `docs/decisions.md`, `docs/backlog.csv`, `apps/mobile/AGENTS.md`, `docs/superpowers/specs/2026-12-05-vc-03-log-dose-stop-design.md` (only if a ruling changed something)

- [ ] **Step 1: Decisions** (5 Dec 2026, "chosen by the user" where it was): checklist scope; a Stop dated in the past cancels unlogged doses after it, past ones included; logs are corrected, never cleared; a dose logged before a back-dated Stop stays correctable; logging cancels the dose's pending reminder; no undo of Stop in VC-03; the first ISO-instant CHECK, on new tables only; any ruling made while building.
- [ ] **Step 2: Backlog:** VC-03 → In Review; add `VC-03-APP,Dose checklist and Stop screens on the phone data layer,Task,VC,High,Proposed,VC-03 LOCAL-01,docs/spec/epics/VC.md`.
- [ ] **Step 3: AGENTS.md:** the data-layer bullet gains `doses` (list, get, log, correct; `actionable`) and `prescriptions.stop`.
- [ ] **Step 4: Run** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`. Expected: all pass. If e2e can't run (no Postgres), say so; don't skip silently.
- [ ] **Step 5: Commit** `VC-03: Record the decisions and update the backlog`, then run the `spec-reviewer` agent against VC-03 and `/spec-check VC-03`.

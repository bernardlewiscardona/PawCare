# RM-02-RX Dose Reminders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate future dose occurrences for fixed-daily prescriptions inside the reminder pass, remind once per dose with the spec's delivery limits, and use Android exact alarms.

**Architecture:** A dose generator runs as a new step of `reconcile()` (future-only, invalidate-then-create, 14 days ahead). A `prescriptionSource` adapter turns valid doses into desired reminders carrying `doseOccurrenceId` and `expiresAt`; the engine's delivery step suppresses expired ones first. A plain `exact-alarms.ts` module plus a runner change re-schedules notifications once exact alarms are allowed.

**Tech Stack:** TypeScript, expo-sqlite / `node:sqlite` in tests, Vitest, `@pawcare/core` (`resolveLocalTime`, `localDate`, `addDays`, `prescriptionLifecycle`), expo-notifications SDK 58.

**Spec:** `docs/superpowers/specs/2026-12-05-rm-02-rx-dose-reminders-design.md` (approved 5 Dec 2026). Background: `docs/superpowers/specs/2026-12-04-rm-02-source-reminders-design.md`.

## Global Constraints

- The pass only ever creates or changes future doses (`scheduled_at_utc > now`); past doses are never created, changed or invalidated.
- `DOSE_LOOKAHEAD` = 14 days; the prescription adapter's desired set reaches back 14 days (`scheduled_at_utc >= now − 14 days`).
- Eligible prescription: this owner's, `schedule_mode = 'FIXED_DAILY'`, care record `status = 'ACTIVE'`, pet `archived_at IS NULL`.
- Occurrence key `dose:{doseOccurrenceId}`; `plannedTrigger` = `scheduled_at_utc`; `lateTrigger = null`; `expiresAt` = next valid dose of the same prescription, or none.
- Delivery order for a passed `PENDING` trigger: expired → `SUPPRESSED` (handoff or not); handoff → `AVAILABLE` at trigger; > 24 h late → `SUPPRESSED`; else `AVAILABLE` at now (delayed when > 15 min).
- Notification text stays `PawCare` / `You have a PawCare reminder`, data `{ occurrenceId }`; no `delivery: 'alarmClock'`.
- Declare `android.permission.SCHEDULE_EXACT_ALARM`, never `USE_EXACT_ALARM`.
- Doses and reminders write no `change_log` rows. Every query scopes by `owner_id`; bound parameters only; never nest `db.read`/`db.write`.
- Migrations are append-only; `LATEST_VERSION` becomes 8.
- No new packages. Commits `RM-02-RX: <imperative>`, repo git identity, no Claude attribution.
- Before done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.

## Review Focus

1. Two prescriptions for one pet with the same daily times → two independent dose sets and reminders (uniqueness is per prescription). Test in Task 3.
2. A time whose local date differs from its UTC date (Manila 00:15 is the previous UTC day) → dates iterate in the prescription's zone and the inclusive end date is judged there. Test in Task 3.
3. A prescription pinned to a zone other than the owner's (`follows_owner_zone = 0`) → doses use the prescription's `time_zone`, never the owner's. Test in Task 3.
4. A dose time exactly equal to `now` → not created (strictly `> now`), so a dose is never created at its own trigger without a reminder chance. Test in Task 3.
5. A prescription already Ended (end date before today) or Planned beyond the window → no doses, no reminders, `hasDailySchedule()` false for Ended. Tests in Tasks 3 and 5.

---

### Task 1: Migration 0008 `dose_occurrences`

**Files:**
- Create: `apps/mobile/src/data/migrations/0008-dose-occurrences.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts` (register), `apps/mobile/src/data/database.ts` (`TableName` gains `'dose_occurrences'`)
- Test: `apps/mobile/src/data/migrations/schema-0008.test.ts`

**Interfaces:**
- Produces: table `dose_occurrences (id, owner_id, prescription_id, scheduled_at_utc, schedule_version, invalidated_at, created_at)`, exactly the spec's SQL; `TableName` `'dose_occurrences'`.

- [ ] **Step 1: Write the failing schema tests** in `schema-0008.test.ts`, following `schema-0007.test.ts` (seed an owner, pet, care record and prescription through the repositories, then raw inserts):
  - `user_version` is 8;
  - a valid row inserts;
  - `length(id) <> 36` fails; `schedule_version = 0` fails;
  - a second row with the same `(prescription_id, schedule_version, scheduled_at_utc)` fails even when the first is invalidated;
  - two valid rows at one `(prescription_id, scheduled_at_utc)` in versions 1 and 2 fail; the same with the first invalidated succeeds;
  - a `prescription_id` of another owner (composite FK) fails; an unknown `prescription_id` fails.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/migrations/schema-0008.test.ts` — Expected: FAIL (no table / version 7).
- [ ] **Step 3: Implement the migration** with the spec's SQL verbatim. The spec asks for "the same ISO CHECK pattern as 0006's `trigger_at_utc`"; 0006 has no timestamp CHECK, so add none (record a ruling). Header comment: mirrors DOSE_OCCURRENCES; `reminder_occurrences.dose_occurrence_id` keeps no FK (table rebuild).
- [ ] **Step 4: Run** the new test and `src/data/migrations/schema.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `RM-02-RX: Add the dose occurrences table`.

### Task 2: Engine — dose fields and the expiry rule

**Files:**
- Modify: `apps/mobile/src/data/reminders/source.ts`, `apps/mobile/src/data/reminders/reconcile.ts`
- Test: `apps/mobile/src/data/reminders/reconcile-expiry.test.ts` (fake adapters; reuse the `setup`/`at` pattern of `reconcile.test.ts`)

**Interfaces:**
- Produces:
  - `type ReminderKind = 'VACCINE' | 'PRESCRIPTION'`;
  - `DesiredOccurrence` gains `doseOccurrenceId?: string` (written to `reminder_occurrences.dose_occurrence_id` on insert) and `expiresAt?: string | null` (ISO UTC).
  - `deliverDue` applies the Global Constraints delivery order using a map `sourceKey(careRecordId, occurrenceKey) → expiresAt` built from this pass's desired set.

- [ ] **Step 1: Write the failing tests.** A fake `PRESCRIPTION` adapter needs a real `PRESCRIPTION` care record (create one with `prescriptions.create`, `scheduleMode: 'AS_NEEDED'` so Task 3's generator, once it exists, adds nothing). Cases, with trigger `T` and `expiresAt` `E = T + 12 h`:
  - at `T + 2 h`, no handoff → `AVAILABLE`, `available_at` = now (delayed);
  - at `E + 1 min`, no handoff → `SUPPRESSED`;
  - at `E + 1 min`, with a handoff row → `SUPPRESSED` (expiry beats handoff);
  - at `T + 1 min`, with a handoff, `E` not passed → `AVAILABLE` at `T`;
  - `expiresAt: null` and 30 h late, no handoff → `SUPPRESSED`; 2 h late → `AVAILABLE`;
  - the inserted occurrence has `dose_occurrence_id` = the adapter's `doseOccurrenceId` (insert a matching `dose_occurrences` row first, or any 36-char id — there is no FK);
  - a vaccine occurrence 2 h late with a handoff is still `AVAILABLE` at its trigger (unchanged).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders/reconcile-expiry.test.ts` — Expected: FAIL (`dose_occurrence_id` null; expired items become AVAILABLE).
- [ ] **Step 3: Implement.** `insertOccurrence` takes the dose id; `deliverDue` reads `s.care_record_id` and `o.occurrence_key` to look up `expiresAt`; keep `ReconcileResult` unchanged (existing tests compare it with `toEqual`).
- [ ] **Step 4: Run** the new test plus `src/data/reminders` — Expected: PASS.
- [ ] **Step 5: Commit** `RM-02-RX: Let a reminder expire before delivery`.

### Task 3: Dose generator

**Files:**
- Create: `apps/mobile/src/data/prescriptions/eligibility.ts`, `apps/mobile/src/data/reminders/dose-generator.ts`
- Modify: `apps/mobile/src/data/reminders/reconcile.ts` (call the generator after the profile check, before step 2), `apps/mobile/src/data/reminders/reminders-repository.ts` (write list gains `'dose_occurrences'`)
- Test: `apps/mobile/src/data/reminders/dose-generator.test.ts`

**Interfaces:**
- Consumes: Task 1 table; `resolveLocalTime`, `localDate`, `addDays` from `@pawcare/core`.
- Produces:
  - `interface EligiblePrescription { id: string; timeZone: string; scheduleVersion: number; startsOn: string; endsOn: string | null; dailyTimes: string[] /* HH:MM */ }`
  - `readEligiblePrescriptions(c: SqlConnection, ownerId: string): Promise<EligiblePrescription[]>` (Global Constraints eligibility; times in one query).
  - `const DOSE_LOOKAHEAD_DAYS = 14`; `generateDoses(c: SqlConnection, deps: DataDeps, ownerId: string, now: Date): Promise<void>` — spec steps 1–3 for every prescription that is eligible or still has a valid future dose.

- [ ] **Step 1: Write the failing tests.** Owner zone Asia/Manila (UTC+8); `openReadyTestData({ now: new Date('2026-12-03T02:00:00Z') })` (10:00 Manila); prescription `dailyTimes: ['08:00', '20:00']`, `startsOn: '2026-12-03'`; run `reminders.reconcile()` through `at(iso)` as in `reconcile.test.ts`. Read rows with `SELECT … FROM dose_occurrences ORDER BY scheduled_at_utc`.
  - creates 28 valid version-1 doses, first `2026-12-03T12:00:00.000Z`, last `2026-12-17T00:00:00.000Z`; a second pass adds none;
  - `startsOn: '2026-11-20'` → same 28 (nothing back-filled); `startsOn: '2026-12-10'` → first `2026-12-10T00:00:00.000Z`;
  - `endsOn: '2026-12-05'` → last `2026-12-05T12:00:00.000Z` (inclusive);
  - at `2026-12-05T02:00:00Z` the window reaches `2026-12-19T00:00:00.000Z`; the earlier rows are unchanged (ids, `invalidated_at` null);
  - zone change: `owner.update({ timeZone: 'America/Los_Angeles' })` then a pass at `2026-12-04T02:00:00Z` → every version-1 dose after that instant is invalidated, version-2 doses start at the first LA 08:00/20:00 after it, version-1 doses before it are untouched, and no version-2 dose is `<= now`;
  - pinned: `follows_owner_zone = 0` set by SQL before the zone change → no new version, doses unchanged; and (Review Focus 3) a prescription pinned to `Europe/London` gets London instants;
  - voided (SQL on `care_records.status`) → future doses invalidated, past (before now) still valid;
  - archive then restore (SQL on `pets.archived_at`, passes between) → future doses invalidated, then the same rows re-validated (same ids, no new rows, no unique-key error), and none in the archived days that are now past;
  - removed and re-added time (SQL delete/insert on `prescription_times`, same version) → invalidated, then re-validated;
  - As needed / Manual → no doses;
  - daylight saving (prescription pinned to `America/New_York`, now `2027-03-10T12:00:00Z`): times `02:00`, `02:30`, `03:00` → on local date `2027-03-14` exactly one dose, at `2027-03-14T07:00:00.000Z`; fall back (now `2027-11-03T12:00:00Z`) time `01:30` → on `2027-11-07` exactly one dose, at `2027-11-07T05:30:00.000Z`;
  - Review Focus 1: two prescriptions, same pet and times → 56 doses;
  - Review Focus 2: Manila time `00:15`, `startsOn '2026-12-04'`, `endsOn '2026-12-05'` → exactly `2026-12-03T16:15:00.000Z` and `2026-12-04T16:15:00.000Z`;
  - Review Focus 4: now `2026-12-03T12:00:00.000Z` exactly at a 20:00 Manila time with `startsOn` that day → no dose at that instant;
  - Review Focus 5: `endsOn: '2026-12-01'` → no doses;
  - `readEligiblePrescriptions` excludes another owner's prescription (`addOtherOwnerPet` + `createPrescriptionRepository`).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders/dose-generator.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** Iterate local dates from `localDate(zone, now)` to `localDate(zone, now + 14 d)`, clamp to `startsOn`/`endsOn`, resolve each time, keep `> now` and `<= now + 14 d`, de-duplicate instants. Invalidate before creating. Re-validate an invalidated row of the current version at a desired instant instead of inserting. Prescriptions to visit: eligible ones plus any with a valid dose `> now` (one query).
- [ ] **Step 4: Run** the new test plus `src/data` — Expected: PASS (existing vaccine reconcile tests unchanged).
- [ ] **Step 5: Commit** `RM-02-RX: Generate future doses in the reminder pass`.

### Task 4: Prescription source and checkSource

**Files:**
- Create: `apps/mobile/src/data/reminders/prescription-source.ts`
- Modify: `apps/mobile/src/data/reminders/reminders-repository.ts` (default adapters `[vaccineSource, prescriptionSource]`; `checkSource` handles `PRESCRIPTION`), `apps/mobile/src/data/types.ts` (`SourceCheck`), `apps/mobile/src/data/index.ts` (export unchanged names)
- Test: `apps/mobile/src/data/reminders/prescription-source.test.ts`

**Interfaces:**
- Consumes: Task 2 fields, Task 3 generator and `readEligiblePrescriptions`.
- Produces:
  - `prescriptionSource: SourceAdapter` (`kind 'PRESCRIPTION'`; desired per Global Constraints);
  - `SourceCheck` adds `{ available: true; kind: 'PRESCRIPTION'; petId: string; recordId: string; doseOccurrenceId: string }`.

- [ ] **Step 1: Write the failing tests** (same setup as Task 3, default adapters):
  - first pass → one reminder schedule (`care_record_kind 'PRESCRIPTION'`) and 28 `PENDING` occurrences, keys `dose:{id}`, `dose_occurrence_id` set, triggers = dose instants;
  - at the first dose's time with a handoff → `AVAILABLE` at its trigger; second pass → no duplicates;
  - push off, 2 h late → `AVAILABLE`, delayed; at the next dose's time (12 h later) → `SUPPRESSED`;
  - the last dose of a course (`endsOn`) with no next dose: 30 h late → `SUPPRESSED`, 2 h late → `AVAILABLE`;
  - zone change → old future reminders `CANCELED`, new ones `PENDING` for version-2 doses;
  - voided → pending reminders `CANCELED`; archived → `SUPPRESSED` and `suppressed_by_archive = 1`; restored → doses back, no new reminders;
  - a prescription created after a dose time that day gets no reminder for it (no dose exists);
  - vaccine reminders in the same pass still work;
  - `checkSource`: available with `petId`, `recordId`, `doseOccurrenceId` for a valid dose; `{ available: false }` for an invalidated dose, voided prescription, archived pet, `CANCELED`/`SUPPRESSED` occurrence, unknown id and another owner's id.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders/prescription-source.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** One query for valid doses of eligible prescriptions `>= now − 14 d`, ordered by prescription then instant; `expiresAt` = the next row of the same prescription. `checkSource` parses `dose:{id}` and re-checks dose validity and eligibility in one query.
- [ ] **Step 4: Run** `src/data` — Expected: PASS.
- [ ] **Step 5: Commit** `RM-02-RX: Remind once per dose`.

### Task 5: Exact alarms and `hasDailySchedule`

**Files:**
- Create: `apps/mobile/src/lib/exact-alarms.ts`, `apps/mobile/src/lib/exact-alarms.test.ts`
- Modify: `apps/mobile/src/lib/notifications-expo.ts` (add `createExpoExactAlarmPermission()`), `apps/mobile/app.json` (`android.permissions: ["android.permission.SCHEDULE_EXACT_ALARM"]`), `apps/mobile/src/data/prescriptions/prescription-repository.ts` (`hasDailySchedule`)
- Test: `apps/mobile/src/data/prescriptions/prescription-repository.test.ts` (or a new `daily-schedule.test.ts`)

**Interfaces:**
- Consumes: `PushState` from `notifications.ts`; `readEligiblePrescriptions` (Task 3); `prescriptionLifecycle`, `localDate`.
- Produces:
  - `interface ExactAlarmOs { granted: boolean; canAskAgain: boolean }`
  - `interface ExactAlarmPermission { read(): Promise<ExactAlarmOs>; request(): Promise<ExactAlarmOs> }`
  - `type ExactAlarmState = 'not-needed' | 'allowed' | 'can-allow' | 'unavailable'`
  - `exactAlarmState(push: PushState, os: ExactAlarmOs, hasDailySchedule: boolean): ExactAlarmState`
  - `PrescriptionRepository.hasDailySchedule(): Promise<boolean>` — any eligible prescription whose lifecycle (today in its zone) isn't `ENDED`.

- [ ] **Step 1: Write the failing tests.** `exactAlarmState` table: push `off`/`needs-permission`/`blocked` → `not-needed`; push `on`, no schedule → `not-needed`; on + schedule + granted → `allowed`; not granted + `canAskAgain` → `can-allow`; not granted + not `canAskAgain` → `unavailable`. `hasDailySchedule`: false with none, with As needed only, with an Ended one (`endsOn` before today), with a voided one, with an archived pet; true with a Planned or Active daily one.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/lib/exact-alarms.test.ts src/data/prescriptions` — Expected: FAIL.
- [ ] **Step 3: Implement.** Expo side maps `getExactAlarmPermissionsAsync`/`requestExactAlarmPermissionsAsync` (`status === 'granted'`, `canAskAgain`). Check the SDK 58 app-config docs that `android.permissions` adds to plugin permissions; if it replaces them, record a ruling and list what's needed.
- [ ] **Step 4: Run** the tests — Expected: PASS; `pnpm --filter mobile typecheck` passes.
- [ ] **Step 5: Commit** `RM-02-RX: Add the exact-alarm permission`.

### Task 6: Runner, re-scheduling and docs

**Files:**
- Modify: `apps/mobile/src/lib/notification-sync.ts`, `apps/mobile/src/lib/reminder-runner.ts`, `apps/mobile/src/components/reminder-runner.tsx`, `docs/decisions.md`, `docs/backlog.csv`, `apps/mobile/AGENTS.md`
- Test: `apps/mobile/src/lib/notification-sync.test.ts`, `apps/mobile/src/lib/reminder-runner.test.ts`

**Interfaces:**
- Consumes: `ExactAlarmPermission` (Task 5).
- Produces:
  - `syncNotifications(deps & { rescheduleAll?: boolean })` — when push is `on` and `rescheduleAll`, every wanted id already scheduled is cancelled and scheduled again (handoffs kept);
  - `RunnerDeps` gains `exactAlarms: Pick<ExactAlarmPermission, 'read'>`; the runner passes `rescheduleAll: true` on the first run after `start()` when granted, and on any run where granted changed from false to true; a failing `read` counts as not granted;
  - `WATCHED_TABLES` gains `'prescriptions'` and `'prescription_times'` (not `'dose_occurrences'`).

- [ ] **Step 1: Write the failing tests.** Sync: with `rescheduleAll` and 3 scheduled wanted ids → 3 cancels then 3 schedules, `recordHandoffs` with all 3; without it → no calls for them; push `off` with `rescheduleAll` → only cancels (unchanged behaviour). Runner (existing fakes): first run granted → `rescheduleAll: true`; second run → false; read false then true → true on the change; read throws → false and the run still syncs; a write to `prescriptions` or `prescription_times` triggers a run, `dose_occurrences` doesn't.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/lib` — Expected: FAIL.
- [ ] **Step 3: Implement**, and wire `createExpoExactAlarmPermission()` into `components/reminder-runner.tsx`.
- [ ] **Step 4: Docs.** `docs/decisions.md`, 5 Dec 2026: the spec's "Docs and backlog" list. `docs/backlog.csv`: VC-02 → Done; RM-02-RX → In Review; RM-01-REGEN → In Review; add `RM-02-RX-APP,Exact-alarm prompt and settings row on the phone,Task,RM,High,Proposed,RM-02-RX LOCAL-01,docs/spec/epics/RM.md` after RM-02-RX. `apps/mobile/AGENTS.md`: doses in the reminders bullet (generator, future-only, 14 days) and the exact-alarm module.
- [ ] **Step 5: Run** the full check `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` (and `pnpm test:e2e` when `apps/api/.env` exists) — Expected: all PASS.
- [ ] **Step 6: Commit** `RM-02-RX: Re-schedule on exact alarms and record the decisions`.

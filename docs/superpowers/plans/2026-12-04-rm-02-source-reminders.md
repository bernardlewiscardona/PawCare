# RM-02 Source Reminders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A source-neutral reminder engine on the phone plus the vaccine source: reminders appear once in the inbox tables and, with push on, as phone-scheduled notifications.

**Architecture:** Migration 0006 adds the ERD's schedule and occurrence tables and a phone-only handoff table. `src/data/reminders` holds the source adapters, a single idempotent `reconcile` pass, and small read/write helpers. `src/lib` holds the OS notification sync and a runner that calls reconcile + sync at start, on foreground, after watched writes and on a timer, mounted once in the root layout.

**Tech Stack:** TypeScript, SQLite (`expo-sqlite` / `node:sqlite` in tests), Vitest, `@pawcare/core`, `expo-notifications` 58.1, React Native `AppState`.

**Spec:** `docs/superpowers/specs/2026-12-04-rm-02-source-reminders-design.md` (and `docs/spec/epics/RM.md`, RM-02; PF-04 for restore)

## Global Constraints

- Branch `RM-02-source-reminders`; commits `RM-02: <imperative summary>`; no Claude trailers.
- Don't change `apps/api`. `packages/core` changes are additive; run `pnpm --filter @pawcare/core build` after editing core.
- Migrations are append-only; new date/time CHECKs use `IS`. Every query filters by `owner_id`; bound parameters only.
- Reconcile writes no `change_log` rows; `notification_handoffs` is phone-only (no version, no log, not uploaded).
- Notification content is fixed: title `PawCare`, body `You have a PawCare reminder`, data `{ occurrenceId }`, channel `reminders`, identifier `reminder:{occurrenceId}`. No pet names or health text in notifications or logs.
- Vaccine key `vaccine-due:{dueItemId}:{dueOn}`; trigger = `dueOn − vaccineLeadDays` at `dateOnlyDeliveryTime` in the owner's zone.
- Sync window: the 50 nearest pending occurrences with a future trigger, only when `pushState === 'on'`.
- Delayed = `available_at − trigger_at_utc > 15 minutes`. A trigger passed without a handoff: ≤ 24 hours late → `AVAILABLE` at now; more → `SUPPRESSED`.
- `src/lib/*.ts` files tested by Vitest never import `expo-*` or `react-native`; Expo code lives in `*-expo.ts` files. Relative imports in `src/lib`.
- Tests: `pnpm --filter mobile exec vitest run <path>`, `pnpm --filter @pawcare/core exec vitest run <path>`.
- Before finishing: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` (`pnpm test:e2e` only if `apps/api/.env` exists).

## Review Focus

1. The owner turns push on after reminders already exist: sync must schedule the existing pending ones, not only new ones. (Task 5)
2. A source changes while the app is open and its notification is already scheduled with the OS: the next sync cancels the OS notification. (Task 5)
3. The OS refuses part of a batch (a cap or a transient error): only scheduled ids get handoffs, the run doesn't abort, and the next run fills the gap. (Task 5)
4. The reminder time has passed but today's delivery time is still ahead and the due date is later: the reminder goes at today's delivery time, not now. (Task 2)
5. Lateness boundaries: exactly 15 minutes late is not delayed; exactly 24 hours late is still shown; 24 hours and a minute is suppressed. (Task 3)

---

### Task 1: Migration 0006

**Files:**
- Create: `apps/mobile/src/data/migrations/0006-reminders.ts`, `apps/mobile/src/data/migrations/schema-0006.test.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts`, `apps/mobile/src/data/migrations/schema.test.ts` (version 6), `apps/mobile/src/data/database.ts` (`TableName` + `'reminder_schedules' | 'reminder_occurrences' | 'notification_handoffs'`)

**Interfaces:**
- Produces: `migration0006` (`version: 6`, `name: 'reminders'`) with the three tables exactly as the design's migration section lists (columns, CHECKs, UNIQUEs, composite FKs, indexes). `notification_handoffs(occurrence_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, handed_at TEXT NOT NULL)`, FK `(owner_id, occurrence_id)` → `reminder_occurrences (owner_id, id)`.

- [ ] **Step 1: Write the failing tests** in `schema-0006.test.ts` (fixture: owner, pet, a VACCINE care record):
  - a VACCINE schedule inserts;
  - no source, two sources, a kind without a record, a record without a kind, and kind `'MEDICAL'` → CHECK;
  - a second schedule for the same record → UNIQUE;
  - another owner's record → FOREIGN KEY;
  - an occurrence inserts with the defaults `state 'PENDING'`;
  - `AVAILABLE` without `available_at` → CHECK;
  - an empty or 201-character key → CHECK;
  - the same `(schedule_id, schedule_version, occurrence_key)` twice → UNIQUE;
  - an invalid state → CHECK;
  - a handoff for an unknown occurrence → FOREIGN KEY.
  - Settle the design's open point with a test: insert a schedule with `custom_reminder_id` set to NULL. If the migration declares an FK to the missing `custom_reminders` table, the insert must still succeed. Declare FKs to missing tables only if it does.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/migrations`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, register it, and widen `TableName`.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-02: Add the reminder schedule and occurrence migration`

### Task 2: Date helpers and the vaccine source

**Files:**
- Modify: `packages/core/src/zone-time.ts`, `packages/core/src/zone-time.spec.ts`, `packages/core/src/index.ts`, `apps/mobile/src/data/reminder-preferences/preferences-repository.ts` (use `nextDeliveryAt`; its tests stay unchanged)
- Create: `apps/mobile/src/data/reminders/source.ts`, `apps/mobile/src/data/reminders/vaccine-source.ts`, `apps/mobile/src/data/reminders/vaccine-source.test.ts`

**Interfaces:**
- Produces (core):
  - `addDays(date: string, days: number): string` (`YYYY-MM-DD`, negative allowed)
  - `nextDeliveryAt(time: string, zone: string, now: Date): { instant: string; adjustment: LocalTimeAdjustment }`: today's `time` in `zone` when strictly after `now`, else tomorrow's.
  - `nextLocalMidnight(zone: string, now: Date): string` (ISO UTC)
- Produces (`source.ts`):
  ```ts
  export type ReminderKind = 'VACCINE';
  export interface SourceContext { ownerId: string; zone: string; prefs: ReminderPreferences; now: Date }
  export interface DesiredOccurrence {
    careRecordId: string; kind: ReminderKind; occurrenceKey: string;
    plannedTrigger: string;        // ISO UTC
    lateTrigger: string | null;    // used when plannedTrigger <= now; null = skip (overdue)
  }
  export interface SourceAdapter { kind: ReminderKind; desired(c: SqlConnection, ctx: SourceContext): Promise<DesiredOccurrence[]> }
  ```
- Produces: `vaccineSource: SourceAdapter`. Eligible sources are due items that are unfulfilled, whose record is ACTIVE and whose pet is not archived, for `ctx.ownerId`.
  - `lateTrigger` is `null` when `dueOn < localDate(zone, now)`.
  - Otherwise it is `nextDeliveryAt(...)`, unless that falls on a date after `dueOn` in the owner's zone, in which case it is `now`.

- [ ] **Step 1: Write the failing tests.**
  - Core:
    - `addDays('2026-03-01', -1)` → `'2026-02-28'`; `addDays('2026-12-31', 1)` → `'2027-01-01'`.
    - `nextDeliveryAt('09:00', 'Asia/Manila', 2026-12-03T00:59Z)` → `2026-12-03T01:00:00.000Z`; at `01:00Z` → `2026-12-04T01:00:00.000Z`.
    - `nextLocalMidnight('Asia/Manila', 2026-12-03T08:00Z)` → `2026-12-03T16:00:00.000Z`.
  - Adapter (`openReadyTestData` at `2026-12-03T00:00:00Z`, owner `Asia/Manila`, defaults):
    - a vaccine due `2026-12-20` → one item, `occurrenceKey` `vaccine-due:{id}:2026-12-20`, `plannedTrigger` `2026-12-13T01:00:00.000Z`.
    - Due `2026-12-06` (7-day trigger passed; 09:00 today still ahead) → `lateTrigger` `2026-12-03T01:00:00.000Z`.
    - At `2026-12-03T02:00Z`, due `2026-12-06` → `lateTrigger` `2026-12-04T01:00:00.000Z`.
    - At `2026-12-03T02:00Z`, due `2026-12-03` → `lateTrigger` `2026-12-03T02:00:00.000Z` (now).
    - Due `2026-12-02` (overdue) → `lateTrigger: null`.
    - No due date → nothing.
    - Excluded: a fulfilled due item (set `fulfilled_by_vaccination_id` by SQL to a second vaccination), a VOIDED record (by SQL), an archived pet (by SQL), and another owner's due item.
    - With `vaccineLeadDays 1` and `dateOnlyDeliveryTime '07:30'` → `plannedTrigger` `2026-12-18T23:30:00.000Z`.
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core exec vitest run src/zone-time.spec.ts` and `pnpm --filter mobile exec vitest run src/data/reminders/vaccine-source.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the core helpers (export them), switch the preview to `nextDeliveryAt` (removing its private `nextDay`), then write `source.ts` and `vaccine-source.ts`.
- [ ] **Step 4: Run** `pnpm --filter @pawcare/core exec vitest run && pnpm --filter @pawcare/core build && pnpm --filter mobile exec vitest run src/data`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-02: Derive vaccine reminders from due dates`

### Task 3: The reconcile pass

**Files:**
- Create: `apps/mobile/src/data/reminders/reconcile.ts`, `apps/mobile/src/data/reminders/reminders-repository.ts`, `apps/mobile/src/data/reminders/reconcile.test.ts`
- Modify: `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`, `apps/mobile/src/data/open.ts` (`PawCareData.reminders`), `apps/mobile/src/data/testing/test-data.ts` (return `reminders`)

**Interfaces:**
- Consumes: Task 2's `SourceAdapter`, `vaccineSource`; Task 1's tables.
- Produces:
  - `reconcile(c: SqlConnection, deps: DataDeps, ownerId: string, adapters: readonly SourceAdapter[]): Promise<ReconcileResult>`
  - `interface ReconcileResult { added: number; canceled: number; suppressed: number; available: number }` (in types.ts)
  - `createRemindersRepository(db, deps, ownerId, adapters = [vaccineSource]): RemindersRepository` with `reconcile(): Promise<ReconcileResult>`, which runs in one `db.write(['reminder_schedules', 'reminder_occurrences', 'notification_handoffs'], …)`. Task 4 adds the other methods.
  - `isDelayed(triggerAt: string, availableAt: string): boolean`, exported from `src/data/index.ts`.
- The algorithm is the design's steps 1–5, including:
  - the keep rule for a late adjustment;
  - "a timing change moves the whole schedule";
  - skipping schedules with `suppressed_by_archive = 1` or `enabled = 0`;
  - never re-creating a key that is `AVAILABLE` in any version;
  - `SUPPRESSED` plus the schedule flag for an archived pet, `CANCELED` otherwise.

- [ ] **Step 1: Write the failing tests** (`openReadyTestData`; move "now" by creating data with a fixed clock and calling `reconcile` through a repository built with a later `deps.now`):
  - **Criterion 1:**
    - A due date gives one schedule (`care_record_kind 'VACCINE'`, `schedule_version 1`) and one PENDING occurrence at the planned trigger.
    - Reconcile twice gives `added 0`.
    - At the trigger it becomes AVAILABLE with `available_at` = now.
  - **Criterion 2:**
    - Fulfilled, voided or due date changed → CANCELED (a changed due date also inserts the new key).
    - Archived pet → SUPPRESSED and `suppressed_by_archive = 1`; clearing `archived_at` then reconciling adds nothing.
    - A lead change from 7 to 1 day → old CANCELED, new PENDING in `schedule_version 2`.
    - A lead change after the occurrence is AVAILABLE → nothing new.
    - A zone change via `owner.update` → replaced in the new zone.
  - **Late rule:** due `2026-12-06` created at `2026-12-03T00:00Z` → PENDING at `2026-12-03T01:00Z`. Reconcile again at `00:30Z` → kept, version 1.
  - **Many keys:** a fake adapter with two keys on one record, where one key's planned trigger changes. Expected: `schedule_version 2` holds both keys as PENDING; version 1 has none PENDING; there are 2 PENDING rows in total.
  - **Outage:** a PENDING occurrence with no handoff found 2 hours late → AVAILABLE and `isDelayed` true. Exactly 24 hours late → AVAILABLE. 24 hours and 1 minute → SUPPRESSED. With a handoff row → AVAILABLE with `available_at` = trigger, `isDelayed` false, and the handoff row deleted.
  - **`isDelayed` boundaries:** exactly 15 minutes → false; 15 minutes and 1 ms → true.
  - **Not set up:** `openTestData` (no profile) with a due item inserted by SQL → reconcile gives all zeros and writes no rows.
  - **Isolation:** another owner's due item is never scheduled. Reconcile writes no `change_log` rows.
  - **Daylight saving:** an owner in `Europe/Malta`, delivery `02:30`, due `2026-04-05` → trigger `2026-03-29T01:00:00.000Z` (shifted).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders/reconcile.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `reconcile`, `isDelayed`, the repository and the wiring.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data && pnpm --filter mobile exec tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-02: Reconcile reminders with their sources`

### Task 4: Upcoming, handoffs and source checks

**Files:**
- Create: `apps/mobile/src/data/reminders/reminders-repository.test.ts`
- Modify: `apps/mobile/src/data/reminders/reminders-repository.ts`, `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`

**Interfaces:**
- Produces on `RemindersRepository`:
  - `upcoming(limit: number): Promise<{ occurrenceId: string; triggerAt: string }[]>`: PENDING occurrences, current schedule version, `trigger_at_utc > now`, ordered by trigger then id, `limit` clamped to 1–100.
  - `recordHandoffs(occurrenceIds: readonly string[]): Promise<void>`: upserts handoff rows only for this owner's PENDING ids; ignores the rest.
  - `clearHandoffs(occurrenceIds: readonly string[]): Promise<void>`
  - `checkSource(occurrenceId: string): Promise<SourceCheck>`, where `type SourceCheck = { available: true; kind: 'VACCINE'; petId: string; recordId: string } | { available: false }` (in types.ts, exported).

- [ ] **Step 1: Write the failing tests:**
  - `upcoming(2)` with three future pending → the two earliest in order; it excludes AVAILABLE, CANCELED and past-trigger rows.
  - `recordHandoffs([pending, available, unknown, otherOwner])` stores only `pending`; `clearHandoffs` removes it.
  - **`checkSource` (criterion 4):** an eligible PENDING or AVAILABLE vaccine reminder → `{ available: true, kind: 'VACCINE', petId, recordId }`. Each of these → `{ available: false }` with no other keys:
    - fulfilled, voided, or the pet archived;
    - the due date changed since;
    - a CANCELED or SUPPRESSED occurrence;
    - an unknown id, `'nope'`, or another owner's id.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders/reminders-repository.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the four methods. `checkSource` reads the due-item id and date back out of the occurrence key.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-02: List upcoming reminders and re-check sources on open`

### Task 5: Notification sync

**Files:**
- Create: `apps/mobile/src/lib/notification-sync.ts`, `apps/mobile/src/lib/notification-sync.test.ts`, `apps/mobile/src/lib/notification-sync-expo.ts`

**Interfaces:**
- Consumes: Task 4's `upcoming`, `recordHandoffs`, `clearHandoffs`; RM-01's `PushState`.
- Produces:
  ```ts
  export const SYNC_WINDOW = 50;
  export interface NotificationScheduler {
    scheduledIds(): Promise<string[]>;                  // occurrence ids we scheduled (prefix stripped)
    schedule(occurrenceId: string, at: Date): Promise<void>;
    cancel(occurrenceId: string): Promise<void>;
  }
  export function syncNotifications(deps: {
    reminders: Pick<RemindersRepository, 'upcoming' | 'recordHandoffs' | 'clearHandoffs'>;
    scheduler: NotificationScheduler; pushState: PushState;
  }): Promise<{ scheduled: number; canceled: number; failed: number }>;
  ```
- Produces (expo file): `createExpoNotificationScheduler(): NotificationScheduler`.
  - Identifier `reminder:{id}`; ids without the prefix are ignored.
  - `scheduleNotificationAsync({ identifier, content: { title: 'PawCare', body: 'You have a PawCare reminder', data: { occurrenceId } }, trigger: { type: SchedulableTriggerInputTypes.DATE, date, channelId: 'reminders' } })`.
  - `getAllScheduledNotificationsAsync` and `cancelScheduledNotificationAsync`.
  - `installForegroundBanner()` calls `setNotificationHandler`, returning `{ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }`.

- [ ] **Step 1: Write the failing tests** with an in-memory fake scheduler and fake reminders:
  - Push `'on'` with 3 upcoming → 3 scheduled, handoffs recorded for all 3.
  - A second sync → nothing new.
  - `'off'`, `'blocked'` or `'needs-permission'` → every scheduled id cancelled and handoffs cleared; nothing scheduled.
  - It asks `upcoming(SYNC_WINDOW)`.
  - **Review focus 1:** sync with `'off'`, then `'on'` → the existing upcoming are scheduled.
  - **Review focus 2:** an id scheduled earlier but no longer upcoming → cancelled and its handoff cleared.
  - **Review focus 3:** `schedule` throws for one of 3 ids → the other 2 are scheduled with handoffs, `failed: 1`, no throw; the next sync schedules the third.
  - A guard test: `notification-sync.ts` contains no `from 'expo-` and no `from 'react-native'`.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/lib/notification-sync.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** both files.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/lib && pnpm --filter mobile exec tsc --noEmit && pnpm --filter mobile exec expo lint`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-02: Keep the phone's scheduled notifications in step with reminders`

### Task 6: The runner and its mounting

**Files:**
- Create: `apps/mobile/src/lib/reminder-runner.ts`, `apps/mobile/src/lib/reminder-runner.test.ts`, `apps/mobile/src/components/reminder-runner.tsx`
- Modify: `apps/mobile/src/app/_layout.tsx` (render `<ReminderRunner />` inside `<DataGate>`, next to the `Stack`)

**Interfaces:**
- Consumes: `reminders.reconcile`, `reminders.upcoming`, `reminderPreferences.get`, `owner.get`, `data.subscribe`; RM-01's `pushState`, `NotificationPermissions`; Task 5's `syncNotifications`, `NotificationScheduler`; core `nextLocalMidnight`.
- Produces:
  ```ts
  export const WATCHED_TABLES: readonly TableName[] =
    ['vaccine_due_items', 'vaccinations', 'care_records', 'pets', 'owners', 'reminder_preferences'];
  export interface RunnerDeps {
    data: Pick<PawCareData, 'reminders' | 'reminderPreferences' | 'owner' | 'subscribe'>;
    permissions: NotificationPermissions; scheduler: NotificationScheduler;
    appState: { current(): 'active' | 'background'; subscribe(cb: (s: 'active' | 'background') => void): () => void };
    timers: { set(cb: () => void, ms: number): unknown; clear(handle: unknown): void };
    now(): Date;
    log(step: 'reconcile' | 'sync', error: unknown): void;
  }
  export function createReminderRunner(deps: RunnerDeps): { start(): () => void; run(): Promise<void> };
  ```
- Each run does `reconcile` → `syncNotifications` → re-arm the timer. While active, the timer is set to `min(first upcoming trigger, nextLocalMidnight(owner zone))` minus now (at least 1 s); it is cleared when the app goes to the background.
- A run requested during a run queues exactly one more.
- `log` receives the step and `error.name` only.
- `components/reminder-runner.tsx` wires the real deps:
  - `useData()`, `createExpoNotificationPermissions()`, `createExpoNotificationScheduler()`;
  - `AppState`, `setTimeout` / `clearTimeout`;
  - `console.warn('[reminders] run failed at', step, name)`;
  - it calls `installForegroundBanner()` once and renders `null`.

- [ ] **Step 1: Write the failing tests** with fakes and a controllable clock and timers:
  - `start()` runs once.
  - The `'active'` event runs once.
  - A `subscribe` notification for `{'vaccine_due_items'}` runs; one for `{'reminder_occurrences'}` doesn't.
  - Three triggers during a run → exactly 2 runs in total.
  - The timer is armed for the earliest of the next trigger and local midnight.
  - Firing the timer runs again.
  - `'background'` clears the timer.
  - `reconcile` throwing → `log('reconcile', …)` with no id or message, and the next trigger runs normally.
  - `start()`'s cleanup unsubscribes everything.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/lib/reminder-runner.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the runner, the component and the layout change.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/lib && pnpm --filter mobile exec tsc --noEmit && pnpm --filter mobile exec expo lint`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-02: Run reminders at start, on foreground, after changes and on time`

### Task 7: Decisions, backlog and docs; full check

**Files:**
- Modify: `docs/decisions.md`, `docs/backlog.csv`, `apps/mobile/AGENTS.md`

- [ ] **Step 1: Update `docs/decisions.md`** with 4 Dec 2026 log entries:
  - the late-vaccine rule (next delivery time; `now` when that would pass the due date; overdue skips);
  - the phone mapping of delivery and outage: no late alerts, delayed after 15 minutes, suppressed after 24 hours without a handoff;
  - reconcile replaces per-source writes;
  - restore keeps reminders off (PF-04);
  - the exact-alarm permission moves to `RM-02-RX`;
  - `RM-01-REGEN`'s vaccine part is delivered.
- [ ] **Step 2: Update `docs/backlog.csv`.** Set RM-02 to `In Review`. Add, each `Task,RM,High,Proposed,…,docs/spec/epics/RM.md`:
  - `RM-02-RX,Prescription dose reminders and exact alarms` (deps `VC-02 RM-02`)
  - `RM-02-AP,Appointment reminders` (deps `AP-01 RM-02`)
  - `RM-02-IN,Inventory alert reminders` (deps `IN-04 RM-02`)
  - `RM-02-APP,Notification tap routing and delayed label` (deps `RM-02 RM-04`)

  Set `RM-01-REGEN`'s dependencies to `RM-01 RM-02 RM-02-RX`.
- [ ] **Step 3: Update `apps/mobile/AGENTS.md`** with "Data layer" bullets:
  - `reminders.reconcile/upcoming/checkSource`, plus `isDelayed`;
  - watch `['reminder_occurrences']`;
  - the adapter pattern: a new source adds a `SourceAdapter` and its tables to `WATCHED_TABLES`;
  - the runner is mounted once in `_layout.tsx`;
  - notification content is generic;
  - re-check with `checkSource` before acting on a tapped notification.
- [ ] **Step 4: Run** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` (plus `pnpm test:e2e` if `apps/api/.env` exists). Expected: all pass.
- [ ] **Step 5: Commit** `RM-02: Record the reminder decisions and update the backlog`

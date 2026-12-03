# RM-02 — Source-based reminders on the phone (engine + vaccine source)

Date: 4 Dec 2026 · Status: approved 4 Dec 2026 · Ticket: RM-02 · Branch: `RM-02-source-reminders`
· Spec: `docs/spec/epics/RM.md` (RM-02), `docs/spec/00-overview.md` (shared requirements),
`docs/design/erd-and-flows.md` §4 and flow 10

## Intent

Care records produce reminders without the owner setting them up again: each source occurrence
appears once in the in-app inbox and, when push is on, as a notification on this phone. RM-02 is
next on the phase-1 path (RM-01 → **RM-02** → VC-02 → MR-03 → MR-04) and VC-04 depends on it.

Release 1 is local-first and notifications are scheduled on the phone (decision 3 Dec 2026).
Nothing runs while the app is closed, so the spec's server pieces change shape:

| Spec (server) | Phone (this design) |
| --- | --- |
| Scheduler checks every minute | One reconcile pass after each relevant write, at app start and on return to the foreground |
| Push via a provider, retries after 1, 5, 15 min | Notifications handed to the OS ahead of time; no provider, nothing to retry |
| `PUSH_DELIVERIES` per device token | Not built (no tokens until AUTH-01). A phone-only `notification_handoffs` table records what was handed to the OS |
| Outage: alert ≤24 h late, labelled delayed; suppress the rest | A trigger the OS already showed is in the inbox on time. One that passed without a notification goes to the inbox only (no late alert), labelled delayed if ≤24 h late, and is `SUPPRESSED` beyond that (kept, not shown) |

Only vaccines exist as a source today. Following the overview ("build a source-neutral reminder
engine first; enable each source only when its lifecycle is implemented"), RM-02 ships the engine
and the vaccine source. The other sources are linked subtasks.

## Goals

- Migration 0006: `reminder_schedules` and `reminder_occurrences` mirroring the PostgreSQL
  baseline, plus the phone-only `notification_handoffs`.
- `reminders.reconcile()`: an idempotent pass that derives what should be scheduled from current
  sources, preferences and the owner's zone; adds, keeps or cancels occurrences; makes passed
  triggers available in the inbox.
- A source-adapter interface and the vaccine adapter.
- `reminders.checkSource(occurrenceId)`: re-checks a reminder's source when a notification or
  inbox item is opened (criterion 4).
- `src/lib/notification-sync.ts`: keeps the OS's scheduled notifications equal to the nearest
  pending occurrences (rolling window), generic content only.
- `src/lib/reminder-runner.ts`: runs reconcile + sync at the right moments, mounted once in the
  root layout.

## Non-goals

- The inbox list, read/dismiss, snooze and "Done" (RM-04); custom reminders (RM-03).
- Prescription dose reminders (`RM-02-RX`, with VC-02), including Android's exact-alarm
  permission. *(Our call, amending the 3 Dec decision that put it in RM-02: without it Android may
  deliver a 09:00 vaccine alert some minutes late, which is harmless days before a due date; set
  dose times are where it matters.)* Appointment reminders (`RM-02-AP`, with
  AP-01/AP-03/AP-04). Inventory alerts (`RM-02-IN`, with IN-04).
- Closing a due item with a later dose and Care Due (VC-04).
- Routing a notification tap to a screen (`RM-02-APP`, or RM-04's inbox work).

## Anti-goals

- A reminder that marks care complete, changes a record or "confirms" anything.
- Health details on the lock screen or in notification payloads: title `PawCare`, body
  `You have a PawCare reminder`, data `{ occurrenceId }` only.
- Duplicate inbox items for one source occurrence, or a burst of old alerts after the app was
  closed for days.
- Inferring a vaccine schedule: no due date entered → no reminder.

## Approaches (decided 4 Dec 2026 by the user)

| Question | Chosen | Rejected |
| --- | --- | --- |
| How reminders follow sources | **One reconcile pass** derives reminders from current state; sources are unchanged and their change is already logged in the same transaction | Each source write also writes its reminders (every source must know about reminders; preference, zone and archive changes each need their own path); deriving on the fly with no occurrence table (RM-04 needs stored read/dismiss/snooze state; data must upload as a copy) |
| Vaccine whose reminder time has already passed, due date not yet passed | **Remind at the next delivery time** (owner chose A) | Skip it (never alerts); remind on the due date |
| Sources in RM-02 | Engine + vaccine source; others are linked subtasks (`RM-02-RX`, `RM-02-AP`, `RM-02-IN`) | All four (three have no source tables yet) |

A consequence of the reconcile pass: a confirmed zone change, a lead-time change or a delivery-time
change is just another reconcile. RM-02 delivers `RM-01-REGEN`'s vaccine part; its dose part
(including regenerating the dose occurrences themselves) arrives with `RM-02-RX`, so
`RM-01-REGEN` stays open and depends on `RM-02-RX`. *(Our call, per CLAUDE.md's "don't mark Done
while an adapter is missing".)*

## Design

### Migration `0006-reminders`

Mirror the baseline (`apps/api/prisma/migrations/…_erd_schema`, hand-written section) with the
CLAUDE.md conversions:

- `reminder_schedules`: `id`, `owner_id`, `care_record_id`, `care_record_kind`,
  `custom_reminder_id`, `inventory_alert_id`, `schedule_version` (≥1), `enabled` (0/1),
  `suppressed_by_archive` (0/1), timestamps, `version` (≥1). CHECKs: exactly one source column
  non-null; `care_record_kind` set iff `care_record_id` is, and in
  `('VACCINE','PRESCRIPTION','APPOINTMENT')`. UNIQUE `care_record_id`, `custom_reminder_id`,
  `inventory_alert_id`, `(owner_id, id)`. FK `(owner_id, care_record_id, care_record_kind)` →
  `care_records (owner_id, id, kind)`.
- `reminder_occurrences`: `id`, `owner_id`, `schedule_id`, `schedule_version`,
  `occurrence_key` (1–200), `dose_occurrence_id`, `trigger_at_utc`, `state`
  (`PENDING|AVAILABLE|CANCELED|SUPPRESSED`), `available_at`, `read_at`, `dismissed_at`,
  `custom_done_at`, `snoozed_from_id`, timestamps. CHECKs: `state <> 'AVAILABLE' OR available_at
  IS NOT NULL`; `snoozed_from_id <> id`. UNIQUE `(schedule_id, schedule_version,
  occurrence_key)`, `(owner_id, id)`, `(owner_id, snoozed_from_id)`. FK `(owner_id, schedule_id)`
  → `reminder_schedules (owner_id, id)`; self-FK for `snoozed_from_id`. Indexes
  `(owner_id, state, trigger_at_utc)` and `(owner_id, trigger_at_utc, id)`.
- The tables for `custom_reminder_id`, `inventory_alert_id` and `dose_occurrence_id` don't exist
  on the phone yet. Keep the columns (so their stories need no table rebuild); declare their FKs
  only if SQLite accepts a FK to a missing table while the column is NULL (prove it in the schema
  test), otherwise leave the FK to the story that adds the parent table. *(Left to the builder,
  with that test.)*
- `notification_handoffs` (phone only, like `pet_selection`: no version, no `change_log`, not
  uploaded): `occurrence_id` PK, `owner_id`, `handed_at`; FK `(owner_id, occurrence_id)` →
  `reminder_occurrences (owner_id, id)`.
- `change_log` gains nothing: reconcile is derived state, not an owner action, so it writes no log
  rows. *(Our call: the source change that caused it is already logged.)*

### Engine (`src/data/reminders/`)

```ts
interface DesiredOccurrence {
  careRecordId: string;          // the schedule's source (vaccine: the vaccination record)
  kind: 'VACCINE';               // later 'PRESCRIPTION' | 'APPOINTMENT'
  occurrenceKey: string;
  plannedTrigger: string;        // ISO UTC, from the source's timing rules
}
interface SourceAdapter {
  kind: DesiredOccurrence['kind'];
  /** Every occurrence that should exist now for this owner (eligible sources only). */
  desired(c: SqlConnection, ctx: { ownerId: string; zone: string; prefs: ReminderPreferences; now: Date }): Promise<DesiredOccurrence[]>;
}
```

`reminders.reconcile(): Promise<{ added: number; canceled: number; available: number }>` in one
`db.write(['reminder_schedules', 'reminder_occurrences', 'notification_handoffs'])`:

1. **Owner not set up** (`profile_completed_at IS NULL`): do nothing (the zone is a placeholder).
2. **Desired set:** collect `desired(...)` from every adapter.
3. **Per desired occurrence:** find or create the schedule for `careRecordId` (`enabled 1`).
   - If an occurrence with this `occurrenceKey` is already `AVAILABLE` in any version of the
     schedule, skip it: it was delivered, and preference or zone changes never re-remind.
   - Work out the trigger:
     - `plannedTrigger` if it is in the future;
     - else, if the source is still not overdue (adapter says so), the **next delivery time** (see
       the vaccine adapter);
     - else none (overdue sources skip past triggers).
   - If the current version has a `PENDING` occurrence with this key: keep it when its trigger is
     the planned trigger, or when the planned trigger has passed and the pending one is a late
     adjustment still in the future. Otherwise the schedule's timing changed.
   - If there is none, insert one in the current version.
   - **A timing change moves the whole schedule:** bump `schedule_version` once, cancel every
     `PENDING` occurrence of the old version, and insert every still-desired, not-yet-delivered key
     of that schedule in the new version. One pending version per schedule at a time, so a
     schedule with many keys (doses in `RM-02-RX`) never ends up with pending items in two
     versions. *(Our call.)*
   - **Schedules marked `suppressed_by_archive = 1` or `enabled = 0` are skipped:** no new
     occurrences, even if the source is eligible again. PF-04 says a restored pet's reminders
     "remain canceled until I explicitly recreate them"; recreating clears the flag (PF-04).
4. **Obsolete:** every `PENDING` occurrence whose key is no longer desired (source fulfilled,
   voided, due date changed) → `CANCELED`. For an archived pet → `SUPPRESSED`, and the schedule's
   `suppressed_by_archive = 1`.
5. **Due now:** every `PENDING` occurrence with `trigger_at_utc <= now`:
   - a handoff row exists (the OS showed it) → `AVAILABLE`, `available_at` = its trigger;
   - otherwise, at most 24 hours late → `AVAILABLE`, `available_at` = `now` (shows as delayed);
   - otherwise → `SUPPRESSED` (kept for history, never shown), as the spec's outage rule says.
   The handoff row is deleted once the occurrence has left `PENDING`.

`delayed` is derived for the contract: `available_at − trigger_at_utc > 15 minutes`. Nothing ever
alerts late: a missed trigger only reaches the inbox. *(Our call.)*

### Vaccine adapter

- Sources: `vaccine_due_items` with `fulfilled_by_vaccination_id IS NULL`, whose vaccination's
  `care_records.status = 'ACTIVE'` and whose pet has `archived_at IS NULL`, for this owner.
- `occurrenceKey = 'vaccine-due:{dueItemId}:{dueOn}'` (a changed due date is a new occurrence).
- `plannedTrigger = resolveLocalTime(dueOn − vaccineLeadDays, dateOnlyDeliveryTime, ownerZone)`.
- Not overdue means `dueOn >= localDate(ownerZone, now)`.
- **Next delivery time** (owner's choice A): today's delivery time in the owner's zone if still
  ahead, else tomorrow's. If that falls after `dueOn` (due today, delivery time passed), use
  `now`. *(Our call for that last case: the vaccine is due today, so the reminder shouldn't wait
  until it's overdue.)*

### Checking a source on open (`reminders.checkSource`)

`checkSource(occurrenceId) → { available: true; kind: 'VACCINE'; petId: string; recordId: string } | { available: false }`.
`available: false` for an unknown, malformed or other owner's id, a `CANCELED` / `SUPPRESSED`
occurrence, or a vaccine source that is now fulfilled, voided or on an archived pet. It never
says why (no names or details). Read-only.

### Notification sync (`src/lib/notification-sync.ts`)

```ts
interface NotificationScheduler {
  scheduled(): Promise<{ id: string }[]>;               // ids we scheduled (prefix 'reminder:')
  schedule(id: string, at: Date): Promise<void>;        // generic content, channel 'reminders'
  cancel(id: string): Promise<void>;
}
syncNotifications(deps: { data; scheduler; pushState: PushState }): Promise<void>
```

- Desired = when `pushState === 'on'`, the 50 nearest `PENDING` occurrences with
  `trigger_at_utc > now` (current schedule version, ordered by trigger then id); otherwise none.
  50 keeps under iOS's 64 pending-notification cap. *(Our call.)* The data layer exposes this as
  `reminders.upcoming(limit)`.
- Cancel scheduled ids not in desired; schedule desired ids not yet scheduled; record handoffs
  with `reminders.recordHandoffs(ids)` and remove them for cancelled ids
  (`reminders.clearHandoffs(ids)`).
- `createExpoNotificationScheduler()` in its own file (`notification-sync-expo.ts`), using
  `expo-notifications` date triggers (check the SDK 58 types), content `PawCare` /
  `You have a PawCare reminder`, data `{ occurrenceId }`, channel `reminders` from RM-01.

### Runner (`src/lib/reminder-runner.ts`)

`createReminderRunner({ data, permissions, scheduler, appState })` → `start(): () => void`.
It runs `reconcile` then `syncNotifications` (with `pushState` from RM-01):

- once at start;
- while the app is in the foreground, at the next pending trigger and at the owner's next local
  midnight (when "overdue" and "next delivery time" change), with one timer re-armed after each
  run, so an open app shows a reminder at its time (the spec's two-minute target);
- when the app returns to the foreground;
- after a committed write touching `vaccine_due_items`, `vaccinations`, `care_records`, `pets`,
  `owners` or `reminder_preferences` (via `data.subscribe`; its own reminder-table writes don't
  re-trigger it).

Runs never overlap: a request during a run queues one more run. The runner also sets the Expo
notification handler so a reminder that fires while the app is open shows as a banner with the
same generic text. *(Our call: the owner asked to be alerted; an open app shouldn't swallow it.)* A failed run is logged by step
and error class only (no ids, names or health text) and retried at the next trigger. Mounted once
in `src/app/_layout.tsx` through a `useReminderRunner()` hook. *(Our call: without it nothing
reminds; it's wiring, not a screen.)*

### Contract additions (`src/data/index.ts`)

`PawCareData.reminders` with `reconcile`, `upcoming`, `recordHandoffs`, `clearHandoffs`,
`checkSource`. Types `ReminderOccurrenceSummary { id; kind; petId; recordId; triggerAt;
availableAt: string | null; delayed: boolean; state }`. Watch
`['reminder_occurrences']` with `useLiveQuery` for future inbox screens.

### Decisions and backlog

- `docs/decisions.md`: log the "next delivery time" rule for late vaccine reminders, the phone
  mapping of the delivery/outage rules (nothing alerts late; delayed is derived), and that
  the vaccine part of `RM-01-REGEN` is delivered by the reconcile pass; and that the exact-alarm
  permission moves from RM-02 to `RM-02-RX`.
- `docs/backlog.csv`: RM-02 → In Progress; add `RM-02-RX` (depends VC-02, RM-02), `RM-02-AP`
  (depends AP-01, RM-02), `RM-02-IN` (depends IN-04, RM-02), `RM-02-APP` (notification tap routing
  and delayed label; depends RM-02, RM-04); `RM-01-REGEN` stays Proposed and its dependencies become `RM-02 RM-02-RX`.
- `apps/mobile/AGENTS.md`: a "Data layer" bullet for `reminders.*`, the runner and the adapter
  pattern.

## Tests (written first)

- **Criterion 1:** a vaccine with a due date creates one schedule and one `PENDING` occurrence at
  `due − 7 days, 09:00` owner time; at its trigger, reconcile makes it `AVAILABLE` exactly once;
  running reconcile twice adds nothing; with push on, sync schedules it once; with push off or
  blocked, nothing is scheduled and the inbox item still appears.
- **Criterion 2:** fulfilling (simulated: set `fulfilled_by_vaccination_id`), voiding the
  vaccination, archiving the pet or changing the due date cancels the pending occurrence and only
  the new eligible one remains; lead-time, delivery-time and zone changes replace a pending
  occurrence (version bump) but never re-create a delivered one.
- **Criterion 3:** no duplicate in-app item: repeated reconcile/sync, a crash between them
  (simulated), or a sync after a partly failed schedule call.
- **Criterion 4:** `checkSource` → available for an eligible source; unavailable for fulfilled,
  voided, archived, cancelled, unknown and other-owner ids, with no details.
- **Late (choice A):** due in 3 days with a 7-day lead → next delivery time today or tomorrow;
  due today after the delivery time → now; already overdue → no occurrence.
- **Archive and restore:** archiving suppresses pending items and flags the schedule; clearing
  `archived_at` alone creates nothing.
- **Many keys per schedule** (engine test with a fake adapter): a timing change leaves exactly one
  pending version and no duplicate items.
- **Outage:** a trigger 30 hours late without a handoff → `SUPPRESSED`; 2 hours late → delayed.
- **Open app:** the runner's timer runs at the next trigger and at local midnight.
- **Delayed:** available on time with a handoff → not delayed; found 2 hours late without a
  handoff → delayed.
- **Owner not set up** → reconcile does nothing.
- **Sync window:** more than 50 pending → only the nearest 50, topped up as they become
  available; handoffs recorded and cleared.
- **Runner:** start, foreground and watched writes each trigger one run; overlapping requests
  coalesce; a reminder-table write doesn't re-trigger; a failure logs no ids.
- **Schema:** 0006 CHECKs and UNIQUEs, one-source rule, composite FKs, `notification_handoffs`
  cascade rules.
- **Daylight saving:** a reminder time in a spring-forward gap uses the shifted instant.

## Left to the builder

File split inside `src/data/reminders` and `src/lib`; the queueing mechanics in the runner; the
exact `expo-notifications` calls for SDK 58; whether the FK for not-yet-built parent tables is
declared (see the migration section); message and log wording.

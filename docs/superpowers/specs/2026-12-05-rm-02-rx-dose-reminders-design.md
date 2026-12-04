# RM-02-RX — Prescription doses, dose reminders and exact alarms

Date: 5 Dec 2026 · Status: approved 5 Dec 2026 · Ticket: RM-02-RX · Branch: `RM-02-RX-dose-reminders`
· Spec: `docs/spec/epics/RM.md` (RM-01 criterion 3, RM-02), `docs/spec/epics/VC.md` (VC-02
criterion 2, VC-03/VC-04 for what comes next), `docs/design/erd-and-flows.md` (dose occurrences,
reminder targets, rule 4 "rolling window"), RM-02 design
`docs/superpowers/specs/2026-12-04-rm-02-source-reminders-design.md`

## Intent

A prescription with fixed daily times (VC-02) should remind the owner at each dose time, on time,
without any setup beyond entering the times. VC-03 (log Taken/Skipped) and VC-04 (Care Due) need
the doses themselves as rows to act on. RM-02 built a source-neutral reminder engine with the
vaccine source only; this ticket adds the prescription source, the dose rows it reminds about, and
Android exact alarms so set dose times aren't deferred by the OS. It also finishes
`RM-01-REGEN`: after a confirmed zone change, future doses (and their reminders) are rebuilt in
the new zone.

## Goals

- Migration 0008: `dose_occurrences`, mirroring the PostgreSQL baseline.
- Dose generation inside `reminders.reconcile()` over a rolling window, idempotent, never touching
  past doses.
- A prescription source adapter: one reminder per dose, at its scheduled instant.
- The spec's dose delivery limits: never after the next dose is due, never more than 24 hours
  late.
- `checkSource` for dose reminders.
- Exact alarms on Android: the permission declared, a check-and-ask module, notifications
  re-scheduled when the permission is granted.

## Non-goals

- Logging Taken/Skipped, Stop, Stopped lifecycle (VC-03); Care Due (VC-04); correcting or voiding a
  prescription (`VC-02-EDIT`); snooze and the inbox (RM-04).
- Screens: the exact-alarm prompt and its settings row (`RM-02-RX-APP`, new), prescription screens
  (`VC-02-APP`), tap routing (`RM-02-APP`).
- Reminders for As needed or Manual prescriptions (VC-02: never turned into daily doses).

## Anti-goals

- A reminder that logs a dose, or any wording that implies the dose was given.
- Doses invented for the past: a prescription entered today as "started two weeks ago" gets no
  back-filled (overdue) doses; a zone change never creates doses before it happened.
- A burst of old dose alerts after the phone was off or the app closed; a dose reminder shown after
  the next dose is due.
- Medication names or times on the lock screen: notification text stays `PawCare` / `You have a
  PawCare reminder`. Alarm-clock mode is not used (it would show a permanent alarm icon and the
  next "alarm" time on the lock screen).

## Approaches (decided 5 Dec 2026 by the user)

| Question | Chosen | Rejected |
| --- | --- | --- |
| Where doses are generated | **Inside the reminder pass** (one more step before the adapters): zone changes, and later Stop and edits, rebuild doses by changing the prescription and letting the next pass work it out | At each prescription write (every future writer must remember, and the window still needs a top-up step); not stored, worked out on demand (reminders must point at a dose row; the ERD stores doses; data uploads as a copy) |
| Exact alarms | **Exact alarms** (`SCHEDULE_EXACT_ALARM`, Expo's default `bestEffort` delivery, which uses `setExactAndAllowWhileIdle` once allowed) | Alarm-clock mode (never deferred, but a permanent status-bar alarm icon and "next alarm" on the lock screen for anyone on daily medicine) |
| A dose reminder missed while the app was closed (push off or never handed to the OS) | **Dropped** after 24 hours (`SUPPRESSED`, kept, never shown), as RM-02 does for vaccines | Shown late as "Missed" (a nudge that could lead to a make-up dose) |

## Design

### Migration `0008-dose-occurrences`

```sql
CREATE TABLE dose_occurrences (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  prescription_id TEXT NOT NULL,
  scheduled_at_utc TEXT NOT NULL,      -- ISO-8601 UTC with milliseconds
  schedule_version INTEGER NOT NULL CHECK (schedule_version >= 1),
  invalidated_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (owner_id, id),
  UNIQUE (prescription_id, schedule_version, scheduled_at_utc),
  FOREIGN KEY (owner_id, prescription_id) REFERENCES prescriptions (owner_id, record_id)
);
CREATE UNIQUE INDEX dose_occurrences_one_valid_per_instant
  ON dose_occurrences (prescription_id, scheduled_at_utc) WHERE invalidated_at IS NULL;
CREATE INDEX dose_occurrences_owner_scheduled ON dose_occurrences (owner_id, scheduled_at_utc);
```

- Timestamp columns use the same ISO CHECK pattern as 0006's `trigger_at_utc` (builder: copy it).
- `reminder_occurrences.dose_occurrence_id` (0006) stays without a foreign key: adding one needs a
  table rebuild. The engine only writes ids it just read from `dose_occurrences` for the same owner
  and prescription. *(Our call; a rebuild can be bundled with LOCAL-03 if wanted.)*
- `dose_logs` is VC-03's.
- `TableName` gains `'dose_occurrences'`. No `change_log` rows: doses are derived from the
  prescription, whose changes are logged (RM-02's rule for reminders).

### Dose generation (step 0 of `reconcile`)

Constant: `DOSE_LOOKAHEAD = 14 days`. *(Our call: 14 days keeps a two-week view ready for VC-04
without thousands of rows; the notification window is the nearest 50 anyway.)*

**The pass only ever creates or changes future doses** (`scheduled_at_utc > now`). Past doses are
never created, changed or invalidated. *(Our call, after the builder check: anchoring past
generation to a version's start needs a "changed at" time the schema doesn't have, and gets
restore, zone changes and future edits wrong. Future-only makes all of them safe by construction:
no back-filled doses at creation, after a zone change, after a pet is restored, or after an edit
adds a time or moves the start earlier. Known limit, in decisions: doses are created 14 days ahead
whenever the app runs, so only an owner who doesn't open the app for more than two weeks has days
with no dose rows; those days had no reminders either.)*

**Eligible prescription:** this owner's, `schedule_mode = 'FIXED_DAILY'`, its care record
`status = 'ACTIVE'`, its pet not archived. (VC-03 adds "not stopped, or only up to `stopped_at`".)

For each prescription of the owner that has a schedule mode of `FIXED_DAILY` or any valid future
dose, with `zone = prescriptions.time_zone` and `v = prescriptions.schedule_version`:

1. **Desired instants** (eligible prescriptions only; empty otherwise): for each local date (in
   `zone`) from today to the date of `now + LOOKAHEAD`, between `starts_on` and `ends_on`
   (inclusive), for each daily time: `resolveLocalTime(date, time, zone)` (a time in a
   spring-forward gap moves to the first valid time; a repeated time uses its first instant), kept
   if `> now` and `<= now + LOOKAHEAD`. Instants are de-duplicated: two times that land on the
   same instant after a gap shift make one dose.
2. **Invalidate** every valid future dose of this prescription that is not a desired instant of
   version `v` (older version, removed time, shortened dates, no longer eligible): `invalidated_at
   = now`. (VC-03 adds "and not logged": an early Taken log keeps its dose.)
3. **Create** each desired instant that has no valid dose:
   - if this version already has an invalidated row at that instant (the prescription became
     eligible again in the same version: pet restored, or an edit put a removed time back), clear
     its `invalidated_at` instead of inserting, since `UNIQUE (prescription_id, schedule_version,
     scheduled_at_utc)` counts invalidated rows;
   - otherwise insert a version-`v` row.

   An instant already covered by a valid dose of an older version keeps that dose (only possible
   for a logged dose once VC-03 lands): the ERD's "regeneration skips instants already logged".

A voided prescription, an archived pet, or a schedule mode changed away from `FIXED_DAILY` (by
`VC-02-EDIT`) has no desired instants: step 2 invalidates its future doses and past ones stay. A
restored pet's prescription gets its future doses back, but its reminder schedule stays
`suppressed_by_archive` (PF-04, unchanged): no reminders until the owner recreates them.

**Contract for later writers** (`VC-02-EDIT`, VC-03 Stop): any change to a prescription's times,
dates, schedule mode or zone bumps `schedule_version`, as the zone follow does (the ERD's "bump and
regenerate"). The generator is correct without the bump (future-only, invalidate-then-create), but
the version is what tells uploaded doses of the old schedule from the new one.

The zone change itself is VC-02's `followOwnerZone` (bumps `schedule_version`); the runner already
re-runs after an `owners` write, so the next pass rebuilds the future. That delivers the dose part
of RM-01 criterion 3 and closes `RM-01-REGEN`.

### Prescription source adapter (`prescription-source.ts`)

- `kind: 'PRESCRIPTION'` (`ReminderKind` gains it).
- Desired: every valid dose of an eligible prescription with `scheduled_at_utc >= now − 14 days`
  (past ones included, so a pending reminder whose time has passed reaches step 5's delivery rules
  instead of being cancelled by step 4; anything older is past every limit anyway).
- `careRecordId` = the prescription; `occurrenceKey = 'dose:{doseOccurrenceId}'`; `plannedTrigger`
  = `scheduled_at_utc`; `lateTrigger = null` (a dose whose time passed before its reminder existed
  gets none: the spec's "skip past triggers").
- `DesiredOccurrence` gains `doseOccurrenceId?: string`, written to
  `reminder_occurrences.dose_occurrence_id`, and `expiresAt?: string`: the next valid dose of the
  same prescription, if any.
- A dose's instant never changes (a new instant is a new dose and key), so dose reminders never
  bump the reminder schedule's version; changed doses retire their reminders through step 4
  (`CANCELED`, or `SUPPRESSED` for an archived pet).

### Delivery limits (engine step 5)

A `PENDING` occurrence whose trigger has passed, in this order:

1. **its `expiresAt` has passed → `SUPPRESSED`, handed to the OS or not** (new: the spec's "never
   send a dose reminder after the next dose is due"; appointments will use their start time);
2. the OS was handed it → `AVAILABLE` at its trigger (unchanged);
3. more than 24 hours late → `SUPPRESSED` (unchanged; the user's choice for doses: dropped, not
   shown as missed);
4. otherwise `AVAILABLE` at `now` (delayed when > 15 min).

*(Our call, after the builder check: a handoff means "given to the OS", not "shown". Expo SDK 58
drops a date trigger that passed while the phone was off when it re-arms alarms at boot, so after
a night with the phone off the handed-off dose reminders were never shown. Checking `expiresAt`
first keeps those out of the inbox once the next dose is due. The cost: when the phone was on and
the alert was shown, the inbox doesn't keep it once the next dose is due; the owner saw it, and
it's no longer actionable. Vaccine reminders have no `expiresAt` and are unchanged.)*

`expiresAt` comes from this pass's desired set (keyed by occurrence key); nothing new is stored.
For the last dose of a course there is no next dose, so only rules 2–4 apply.

### Checking a source on open

`SourceCheck` gains `{ available: true; kind: 'PRESCRIPTION'; petId; recordId; doseOccurrenceId }`.
Unavailable when the occurrence is `CANCELED`/`SUPPRESSED`, the dose is invalidated, the
prescription is voided or no longer `FIXED_DAILY`, or the pet is archived. An old dose whose next
dose has passed is still available (VC-03 lets the owner log what happened). Never says why.

### Exact alarms (Android)

- `app.json`: `android.permissions` gains `android.permission.SCHEDULE_EXACT_ALARM` (not
  `USE_EXACT_ALARM`, which Google Play reserves for alarm-clock and calendar apps). Builder: check
  that listing permissions in SDK 58 adds to, rather than replaces, those plugins contribute.
- `src/lib/exact-alarms.ts` (plain logic, tested):
  ```ts
  interface ExactAlarmPermission {
    read(): Promise<{ granted: boolean; canAskAgain: boolean }>;
    /** Opens the phone's "Alarms & reminders" setting; resolves on return. */
    request(): Promise<{ granted: boolean; canAskAgain: boolean }>;
  }
  type ExactAlarmState = 'not-needed' | 'allowed' | 'can-allow' | 'unavailable';
  function exactAlarmState(push: PushState, os, hasDailySchedule: boolean): ExactAlarmState;
  ```
  `not-needed` when push isn't `on` or there is no eligible daily schedule; iOS and Android < 12
  report granted. The Expo side (`getExactAlarmPermissionsAsync`,
  `requestExactAlarmPermissionsAsync`) goes in `notifications-expo.ts`.
- `prescriptions.hasDailySchedule(): Promise<boolean>` — any eligible prescription whose lifecycle
  isn't Ended.
- **Re-scheduling:** alarms set while the permission was off stay inexact. The runner remembers the
  last permission it saw; on the first run after start and whenever it changes to granted, sync
  cancels and re-schedules every notification it keeps (≤ 50). `syncNotifications` gains
  `{ rescheduleAll?: boolean }`.
- **When to ask** (for `RM-02-RX-APP`): after saving a daily-schedule prescription while the state
  is `can-allow`, explain once ("Allow exact alarms so dose reminders arrive on time") and open the
  setting; remember a "Not now" on this phone; the reminder settings screen always shows the state
  with an "Allow" action. Nothing breaks if the owner never allows it: reminders may arrive a few
  minutes late.

### Runner and wiring

- `WATCHED_TABLES` gains `'prescriptions'` and `'prescription_times'` (not `dose_occurrences`,
  which only reconcile writes).
- `reminders.reconcile` writes `['reminder_schedules', 'reminder_occurrences',
  'notification_handoffs', 'dose_occurrences']`; the adapter list becomes
  `[vaccineSource, prescriptionSource]`.
- The pass already runs at start, on foreground, at the next trigger and at local midnight, which
  keeps the 14-day window topped up while the app is used.
- Known limit, logged in decisions: with push on, the phone holds the nearest 50 reminders. An
  owner with many daily doses (e.g. three pets, four times a day: about four days) must open the
  app every few days to keep alerts coming; the inbox still fills in when they do.

### Docs and backlog

- `docs/decisions.md` (5 Dec 2026): approach 1; exact alarms, not alarm clock; dose reminders
  missed by 24 h are dropped and none is shown after the next dose, even one handed to the OS;
  doses are only ever created for the future (14 days ahead), so none are back-filled; the contract
  that schedule edits bump `schedule_version`; the 50-reminder limit.
- `docs/backlog.csv`: VC-02 → Done; RM-02-RX → In Progress (In Review at the PR); `RM-01-REGEN` →
  closed with this ticket (same status as RM-02-RX); add `RM-02-RX-APP` (exact-alarm prompt and
  settings row; depends RM-02-RX, LOCAL-01).
- `apps/mobile/AGENTS.md`: doses in the data-layer bullet; the exact-alarm module.

## Tests (written first)

- **Generation:** a 08:00/20:00 prescription created today at 10:00 gets 20:00 today onward, 14
  days ahead, none before creation; a start date in the past back-fills nothing; a start date next
  week starts then; the end date is inclusive in the prescription's zone; running twice adds
  nothing; the window moves forward as `now` advances; no pass ever creates or changes a past dose.
- **Archive and restore:** archiving invalidates future doses; clearing `archived_at` re-validates
  the future ones in the same version (no unique-key failure, no doses for the archived days) and
  creates no reminders (schedule stays suppressed), and vaccine reminders in the same pass still
  work (a unique-key failure would abort the whole pass).
- **App closed:** doses made before the app closed stay as they are; on the next pass after 20
  days closed, only future doses are added (none for the missing days).
- **Removed and re-added time** (simulated edit, same version): the future dose is invalidated,
  then re-validated.
- **Zone change:** future doses move to the new zone in version 2; past doses keep version 1; no
  version-2 dose before the change; reminders for the old doses are cancelled and new ones pending;
  a pinned prescription (`follows_owner_zone = 0`) doesn't move.
- **Ineligible:** voided prescription, archived pet → future doses invalidated, past kept,
  reminders cancelled / suppressed; As needed and Manual → no doses, no reminders.
- **Daylight saving:** a time in a spring-forward gap moves to the first valid time; two times in
  the gap make one dose; a repeated time makes one dose at its first instant.
- **Reminders:** one pending reminder per future dose, `dose_occurrence_id` set; at the dose time
  it becomes available once; with a handoff it's on time; with push off and 2 hours late it's
  delayed; 30 hours late it's suppressed; after the next dose's time it's suppressed even when only
  a few hours late, **with or without a handoff**; the last dose of a course (no next dose) follows
  the handoff and 24-hour rules; a dose created after its time has no reminder.
- **checkSource:** available for a valid dose; unavailable for an invalidated dose, a voided
  prescription, an archived pet, cancelled/suppressed occurrences, unknown and other-owner ids.
- **Exact alarms:** `exactAlarmState` table (push off, no schedule, granted, can ask, cannot ask);
  the runner re-schedules everything on the first run and after a grant, and not otherwise.
- **Schema:** 0008 CHECKs, uniques (including one valid dose per instant), the composite FK.
- **Engine:** `expiresAt` on a fake adapter; a vaccine reminder is unaffected.

## Left to the builder

File split (`dose-generator.ts` beside the adapters is suggested); query shapes and batching for
the generator; the exact ISO CHECK expression; Expo call details for SDK 58; wording of logs.

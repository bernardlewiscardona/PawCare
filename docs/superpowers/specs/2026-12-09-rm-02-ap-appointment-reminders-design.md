# RM-02-AP — Appointment reminders (with RM-04-AP)

Date: 9 Dec 2026 · Status: approved 9 Dec 2026 · Tickets: RM-02-AP, RM-04-AP (folded in) ·
Branch: `RM-02-AP-appointment-reminders` · Spec: `docs/spec/epics/RM.md` (RM-01 lead time, RM-02
triggers and outage rules, RM-04 snooze limit), `docs/spec/epics/AP.md` (AP-01 "receive
reminders"), `docs/superpowers/specs/2026-12-04-rm-02-source-reminders-design.md` (the engine),
`docs/superpowers/specs/2026-12-08-rm-04-reminder-inbox-design.md` (the inbox)

## Intent

An owner who records a visit (AP-01) is reminded of it before it starts, at the lead time they
chose in their reminder settings (1 hour or 24 hours, RM-01). The reminder lands in the inbox like
every other reminder, can be snoozed but never past the visit's start, and opening it leads to the
visit. AP-03 (reschedule), AP-04 (cancel) and AP-05 (outcomes) then only change the visit; the
reminder pass follows.

## Goals

- An appointment source for the reminder engine (`appointmentSource`), added to the default
  adapters and the runner's watched tables.
- Inbox support (the folded-in `RM-04-AP`): appointment items listed with the visit's title,
  counted unread, read and dismissed; a snooze limit with appointment wording; opening an item
  checks the visit and points to it.
- Contract notes in `apps/mobile/AGENTS.md`, a decision entry, backlog updates.

## Non-goals

- A migration: `reminder_schedules.care_record_kind` already allows `'APPOINTMENT'`.
- Exact alarms: a 1-hour or 24-hour reminder a few minutes late is harmless (exact alarms stay a
  dose-reminder feature, RM-02-RX).
- `appointments.schedule_version`: it mirrors the PostgreSQL column and is AP-03's to bump; the
  reminder's occurrence key already changes with the start time.
- Screens and notification tap routing: `RM-04-APP` and `RM-02-APP`.

## Anti-goals

- No reminder after a visit has started: not delivered late, not handed to the OS, not via snooze.
- No reminder that marks or implies attendance; opening a reminder changes nothing about the visit.
- No visit text on the lock screen: notifications stay generic (as today).
- No reminder right after the owner saves a visit (user's choice, below).

## Approaches

1. **A source adapter in the existing engine (chosen; the one sensible way).** Cancellation,
   versioning, outage delivery, the 24-hour limit, `expiresAt` and the inbox already exist for
   the other sources.
2. Scheduling appointment alerts separately from the engine: rebuilds all of the above, and two
   systems would disagree about what is pending. Dropped.

Scope options the user chose between: **fold RM-04-AP in (chosen)**; inbox listing only, with
snooze wording and routing left for RM-04-AP; or phone notifications only. Folding in gives the
owner the whole feature at once and closes one backlog row.

## Design

### Which visits get a reminder

`appointmentSource.desired` returns one reminder for each appointment with `status = 'PLANNED'`,
`starts_at_utc > now`, and its pet not archived. A visit that is canceled, completed, missed or
started, or whose pet is archived, is no longer wanted, so the engine retires its pending
reminder (existing behaviour for every source).

### Timing

- `plannedTrigger` = start − `prefs.appointmentLeadMinutes` (60 or 1440). The owner's time zone
  is not involved: the start is an instant, so a zone change (RM-01) moves nothing.
- `lateTrigger` (used only when `plannedTrigger` has passed), **the user's choice, A**: start − 60
  minutes when that is still after now, otherwise `null` (no reminder). A visit saved 3 hours
  ahead with the 24-hour lead is reminded 1 hour before; one saved 30 minutes ahead is not
  reminded. Switching from 1 hour to 24 hours on the day of a visit keeps the 1-hour reminder
  (the engine's late-adjustment rule keeps a pending row at or before `lateTrigger`).
- `expiresAt` = start: the engine then never delivers it after the start, even within the 24-hour
  outage window, and `notification-sync` never hands it to the OS past that point.
- `occurrenceKey` = `appointment:{recordId}:{startsAtUtc}`. A moved start (AP-03) is a new key,
  so the old reminder is retired and a shown one never blocks the new time.

### Inbox (RM-04-AP)

- `InboxItem.kind` and `ReminderKind` gain `'APPOINTMENT'`; the item's `title` is the visit's
  title. List, unread count, read, dismiss and the archived-pet rules work as for other kinds.
- Snooze: a follow-up that would trigger at or after the start, or a visit that has already
  started, is refused with `CONFLICT` and "The visit starts before then, so this reminder can't be
  snoozed." (instead of the dose wording).
- Mark Done: refused as for vaccines and doses (the outcome is recorded on the visit, AP-05).
- `SourceCheck` gains `{ available: true; kind: 'APPOINTMENT'; petId; appointmentId }`: available
  while the visit is Planned and its pet is not archived, even after the start (the visit then sits
  in Needs Update, where the owner records what happened). Otherwise `{ available: false }`.
  `reminders.checkSource` and `inbox.open` use it.

### Wiring

- `DEFAULT_ADAPTERS` gains `appointmentSource`; `WATCHED_TABLES` gains `'appointments'`.
- Key parsing for `checkSource` gains the appointment key.

## Tests

- Source: Planned future visit → one reminder at start − lead, for both leads; Canceled,
  Completed, Missed, started, archived-pet visits → none; another owner's visits never read.
- Late fallback: saved 3 hours ahead with 24 hours → trigger start − 1 hour; saved 30 minutes ahead
  → none; lead switched 1 h → 24 h with the visit 5 hours ahead → the 1-hour reminder is kept, not
  re-versioned; switched 24 h → 1 h with the visit 30 hours ahead → moves to start − 1 hour.
- Through `reconcile`: canceling the visit (a direct status change, as AP-04 will do) or archiving
  the pet retires the pending reminder; a reminder missed while the phone was off is delivered late
  and labelled delayed if the visit hasn't started, suppressed if it has; a time-zone change moves
  nothing; a changed start (direct update, as AP-03 will do) retires the old key and adds the new.
- Inbox: listed with the visit title and `kind: 'APPOINTMENT'`, unread count, dismiss; snooze within
  15 minutes of the start → the appointment wording; snooze earlier → a follow-up; Done → refused;
  `open` → the visit while Planned, unavailable after cancel or pet archive, available after start.
- Runner: a write to `appointments` triggers a pass.

## Left to the builder

- File names inside `src/data/reminders`, and whether the started-visit snooze refusal is detected
  from the missing desired item or from the visit itself, as long as the wording is the one above.

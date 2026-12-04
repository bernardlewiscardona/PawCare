# VC-03 — Log a dose and stop a prescription

Date: 5 Dec 2026 · Status: approved 5 Dec 2026 · Ticket: VC-03 · Branch: `VC-03-log-dose-stop`
· Spec: `docs/spec/epics/VC.md` (VC-03; VC-02 and VC-04 for context), `docs/design/erd-and-flows.md`
(DOSE_LOGS, prescription rules, flow "Owner stops or voids prescription"), RM-02-RX design
`docs/superpowers/specs/2026-12-05-rm-02-rx-dose-reminders-design.md` (dose generation, the
prescription reminder source, the contract for later writers)

## Intent

The owner wants to track what actually happened with a treatment: tick each scheduled dose as
Taken or Skipped, fix a wrong tick, and stop a treatment that's over so it stops producing doses
and reminders. The dose log is a **checklist against the schedule**, not a full record of
everything the pet was given (chosen by the user, 5 Dec 2026). VC-04 (Care Due) builds on it: a
dose is Overdue only while it has no log, and stopped doses never show.

## Goals

- Migration 0009: `dose_logs` (mirroring the PostgreSQL baseline), and `change_log` accepting
  `dose_log` entries.
- Log Taken or Skipped for a dose, once; correct it later with a version check and an audit entry.
- Stop an Active prescription at a time no later than now; cancel its unlogged doses after that
  time (past ones included) and its reminders; keep and show what was logged.
- A Stopped lifecycle, worked out from `stopped_at`.
- Read access for the app developer: a prescription's dose checklist and a single dose with its
  current state.

## Non-goals

- Logging As needed or Manual prescriptions, or doses with no record (days the app wasn't opened
  for over two weeks, days before a prescription was entered): no dose record exists to tick. A
  complete "what was given" record is a possible later ticket, not this one.
- Undoing a Stop: a Stop made by mistake is corrected through `VC-02-EDIT`.
- Care Due and overdue status (VC-04); the reminder inbox, dismiss and snooze (RM-04); voiding or
  editing a prescription (`VC-02-EDIT`).
- Screens: the dose checklist, log and correct sheets, and the Stop sheet are `VC-03-APP` (new).
- Stock: logging never touches inventory (there is none yet, and Taken never deducts stock).

## Anti-goals

- A reminder, a notification tap or a read that logs a dose. Only the owner's explicit Taken or
  Skipped does.
- Clearing a log back to "not logged": that's a delete, and everyday corrections never delete.
- Logging a dose on a later day than today, as if it had happened.
- Stopped doses that later show as Overdue in Care Due.
- Medication names, notes or statuses in `change_log` (field names only) or in logs.

## Approaches

**What the dose log is** (user, 5 Dec 2026): a **checklist** of the scheduled dose records,
matching the spec ("Given a dose occurrence") and the data model (`dose_logs.dose_occurrence_id`
is required). Rejected: a complete record, where As needed and unrecorded doses can be logged
too, which needs dose records created by hand that the data model doesn't have.

**A Stop dated in the past** (user, 5 Dec 2026): **Stop cancels every unlogged dose after the stop
time in the same write, past ones included**; logged doses stay. Stop is the one action allowed
to change past doses, and never a logged one. Rejected: leave past doses alone and have every
reader work out "stopped, so not due" (every screen repeats the rule); Stop always effective now
(drops the spec's choice of stop time).

**Where it's built** (only one sensible way, agreed with the user): the established pattern. New
writes in the phone data layer beside prescriptions; shared rules in `@pawcare/core`; reminders
follow from the data through the reminder pass, which already re-runs when a watched table
changes. Rejected: cancelling reminders directly inside the log and Stop writes, turned down in
RM-02-RX because every writer would have to remember it and it duplicates the pass.

## Design

### Migration `0009-dose-logs`

```sql
CREATE TABLE dose_logs (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  dose_occurrence_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('TAKEN','SKIPPED')),
  acted_at TEXT NOT NULL,              -- ISO-8601 UTC with milliseconds (see below)
  actor_owner_id TEXT NOT NULL REFERENCES owners (id),
  note TEXT CHECK (note IS NULL OR (length(trim(note)) >= 1 AND length(note) <= 500)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (owner_id, dose_occurrence_id),
  FOREIGN KEY (owner_id, dose_occurrence_id) REFERENCES dose_occurrences (owner_id, id)
);
CREATE INDEX dose_logs_actor_owner_id ON dose_logs (actor_owner_id);
```

- The note limit (500) is the PostgreSQL baseline's `dose_logs_note_check`.
- No earlier phone migration checks the shape of an instant (`trigger_at_utc`, `scheduled_at_utc`
  and `invalidated_at` are plain `TEXT`). `acted_at`, `created_at` and `updated_at` get the first
  one: a CHECK that the value is `YYYY-MM-DDTHH:MM:SS.sssZ` and a real instant (e.g. `strftime('%Y-%m-%dT%H:%M:%fZ', x) IS x`;
  builder confirms the expression in a schema test). *(Our call: new tables get it; old ones aren't
  rebuilt for it.)*
- `change_log` is rebuilt (as 0003 and 0005 did) so `entity_type` also accepts `'dose_log'`.
- `prescriptions.stopped_at` already exists (0007, empty until now). Its CHECK (ISO instant) needs a
  rebuild of `prescriptions`, so it's checked in the repository instead. *(Our call: a rebuild of a
  table with dependants is risky for one CHECK; LOCAL-03 can bundle it.)*
- `TableName` gains `'dose_logs'`.

### Shared rules (`@pawcare/core`)

- `PrescriptionLifecycle` gains `'STOPPED'`. `prescriptionLifecycle(dates, today, stoppedAt)`:
  Stopped whenever `stoppedAt` is set, ahead of Planned/Active/Ended; otherwise unchanged. Voided
  stays a record `status`, not a lifecycle.
- `DOSE_LOG_STATUSES = ['TAKEN', 'SKIPPED']`; `normalizeDoseNote(value)`: trimmed, blank → `null`,
  up to 500 code points ("Enter a note of up to 500 characters.").
- `checkStopTime(local, zone, startsOn, now)`: a local date and `HH:MM` in the prescription's zone
  → an instant, or a field error:
  - a time that doesn't exist (spring-forward gap) → "This time doesn't exist on that date because
    the clocks changed. Choose another time." (shared requirement: reject nonexistent times);
  - a time that happens twice (fall-back) needs `repeated: 'EARLIER' | 'LATER'`; without it →
    "This time happens twice on that date. Choose the earlier or the later one." (shared
    requirement: ask on ambiguous times). `resolveLocalTime` gives the first instant; the core
    gains the second.
  - before 00:00 on `startsOn` → "The stop time can't be before the treatment started."
  - after `now` → "The stop time can't be in the future."

### Contract (`src/data/index.ts`, types)

```ts
interface Prescription {
  // …existing fields
  lifecycle: PrescriptionLifecycle;      // now including 'STOPPED'
  stoppedAt: string | null;              // ISO UTC
}

interface DoseLog {
  status: 'TAKEN' | 'SKIPPED';
  note: string | null;
  actedAt: string;                       // when it was logged (ISO UTC)
  version: number;
  updatedAt: string;
}

interface Dose {
  id: string;
  prescriptionId: string;
  petId: string;
  scheduledAt: string;                   // ISO UTC
  timeZone: string;                      // the prescription's zone, for display
  log: DoseLog | null;
  /** The owner may log it now (when unlogged) or correct its log (when logged). */
  actionable: boolean;
}

interface PrescriptionRepository {
  // …existing
  /** Stops an Active prescription. Omit `at` to stop now. */
  stop(input: {
    id: string;
    version: number;
    at?: { date: string; time: string; repeated?: 'EARLIER' | 'LATER' };
  }): Promise<Prescription>;
}

interface DoseRepository {
  /** Newest first, ID tiebreak, page 20 / max 100. */
  listForPrescription(prescriptionId: string, query?: { limit?: number; cursor?: string }): Promise<DosePage>;
  get(doseId: string): Promise<Dose>;
  log(input: { doseId: string; status: 'TAKEN' | 'SKIPPED'; note?: string }): Promise<Dose>;
  correct(input: { doseId: string; version: number; status?: 'TAKEN' | 'SKIPPED'; note?: string | null }): Promise<Dose>;
}
```

Repository location: `src/data/doses/` (our call), exposed as `useData().doses`.

### Which doses are listed and which can be acted on

**Listed** (`listForPrescription`): the prescription's valid doses (`invalidated_at IS NULL`)
scheduled on or before the end of today in the prescription's zone. Logged doses are always valid
(nothing invalidates them, see below), so every log is listed. Invalidated doses never appear:
they were never real doses. Works for any status and lifecycle, archived pets included (history
stays readable).

**Actionable** (log or correct), all of these:

- the dose is valid and its local date (prescription's zone) is today or earlier;
- the prescription's care record is `ACTIVE` (not voided; the spec blocks new logs for voided,
  and we block corrections too, since a voided record is history);
- the pet isn't archived;
- the dose is logged (it can always be corrected), or the prescription isn't stopped, or the dose
  is scheduled before `stopped_at`. *(Our call, after the builder check: a dose ticked early and
  then left behind by a Stop dated before it keeps its log, and a mistaken tick there must still
  be fixable.)*

Ended prescriptions stay actionable for their past doses. `actionable` is returned so the screen
shows the current state before offering an action (the spec's edge case); the write checks again.

### Logging (`doses.log`)

One write over `['dose_logs', 'change_log']`:

1. Read the dose with its prescription, record and pet, owner-scoped. Unknown or another owner's →
   `NOT_FOUND`. Not actionable → `NOT_FOUND` when the pet is archived (as other edits do),
   otherwise `VALIDATION_FAILED` on `doseId` with a reason ("You can log this dose on its day.",
   "This treatment was voided.", "This dose is after the treatment was stopped.").
2. Already logged: same status and the same note (or no note sent) → return the dose unchanged
   (a repeated tap creates nothing); a different status or a different note → `CONFLICT` with the
   current dose (the screen shows it and offers Correct). *(Our call: a second tap never silently
   overwrites and never silently drops what the owner typed; correcting needs `version`.)*
3. Insert `status`, `note` (normalized), `acted_at = now`, `actor_owner_id = owner`, version 1.
4. `change_log`: entity `dose_log`, version 1, action `dose.logged`, fields `['status']` plus
   `'note'` when given.

`acted_at` is the time of the tap, not a "given at" time the owner enters. *(Our call: the spec
asks for action time; the owner can say more in the note.)*

### Correcting (`doses.correct`)

One write over `['dose_logs', 'change_log']`: dose must be actionable and logged (no log →
`NOT_FOUND`); stale `version` → `CONFLICT` with the current dose; nothing changed → return
unchanged. Otherwise update `status` and/or `note` (`null` clears the note), `acted_at = now`,
`updated_at = now`, `version + 1`; `change_log` action `dose.log_corrected` with the changed field
names. No inventory effect. A log can never go back to "not logged".

### Stopping (`prescriptions.stop`)

One write over `['care_records', 'prescriptions', 'dose_occurrences', 'change_log']`:

1. Read the prescription, owner-scoped; unknown → `NOT_FOUND`; pet archived → `NOT_FOUND`.
2. Stale `version` (care record) → `CONFLICT` with the current prescription. Only `ACTIVE` record
   and lifecycle `ACTIVE` can be stopped; already Stopped, Planned, Ended or voided →
   `VALIDATION_FAILED` ("Only a current treatment can be stopped.").
3. The stop instant: `now` when `at` is omitted, otherwise `checkStopTime(at, time_zone,
   starts_on, now)`.
4. Update `prescriptions`: `stopped_at`, `schedule_version + 1` (the RM-02-RX contract);
   `care_records`: `version + 1`, `updated_at`.
5. Invalidate every unlogged valid dose of this prescription with `scheduled_at_utc >= stopped_at`
   (`invalidated_at = now`), past and future. A dose exactly at the stop time is cancelled. *(Our
   call: "stopped at 08:00" means no 08:00 dose; one already given was logged and stays.)*
6. `change_log`: entity `care_record`, the new version, action `prescription.stopped`, fields
   `['stoppedAt', 'scheduleVersion']`.

The reminder pass (re-run because `prescriptions` changed) then cancels pending reminders for the
stopped prescription and the notification sync removes them from the OS.

### Changes to RM-02-RX code

- **Eligibility** (`readEligiblePrescriptions`): adds `p.stopped_at IS NULL`. So the generator
  creates no doses for a stopped prescription and `hasDailySchedule` ignores it.
- **Prescription source query:** `prescriptionSource.desired` picks doses with its own SQL (it
  uses `readEligiblePrescriptions` only for `expiresAt`), so that query also gains
  `p.stopped_at IS NULL`: a stopped prescription wants no reminders, past-dose ones included
  (stopping ends the nudges).
- **Dose generator, step 2:** never invalidates a logged dose (the RM-02-RX design's "VC-03 adds
  'and not logged'"). A logged future dose (logged early today) keeps its instant through a zone
  change or edit; the existing "covered" rule then keeps the new version from adding a second dose
  at the same instant. Known edge: after a zone change, a dose logged early today may sit next to
  the new version's dose at a shifted instant. Rare (logged early on the day of a zone change);
  accepted.
- **Prescription source, logged doses:** a logged dose has no desired reminder, so step 4 cancels its pending
  one and the sync removes it from the OS. `expiresAt` is still worked out over all valid doses,
  logged ones included, before logged doses are dropped (otherwise a dose before a logged one
  would expire a dose too late).
- **Inbox items already shown** (`AVAILABLE`) are left alone: dismissing them is RM-04.
  `checkSource` is unchanged: a logged dose stays valid, so tapping its notification opens the dose
  with its current state; a dose cancelled by Stop is invalidated, so it reads as unavailable.
- **Runner:** `WATCHED_TABLES` gains `'dose_logs'`.

### Docs and backlog

- `docs/decisions.md` (5 Dec 2026): the checklist scope (As needed, Manual and unrecorded doses
  can't be logged); a Stop dated in the past cancels unlogged doses after it, past ones included;
  logs can be corrected but never cleared; logging cancels the dose's pending reminder; no undo of
  Stop in VC-03.
- `docs/backlog.csv`: VC-03 → In Progress (In Review at the PR); add `VC-03-APP` (dose checklist,
  log and correct sheets, Stop sheet; depends VC-03, LOCAL-01).
- `apps/mobile/AGENTS.md`: dose logs and Stop in the data-layer bullet.

## Tests (written first)

Mapped to the spec's Given/When/Then and edge cases.

- **Log (criterion 1):** Taken and Skipped each store one log with status, `acted_at`, actor and
  note; a second identical call returns the same log and adds no row or change-log entry; a
  second call with the other status → `CONFLICT` with the current dose, nothing changed; note
  blank → `null`; 501 characters → field error.
- **Which doses:** a dose earlier today and one later today can be logged; tomorrow's →
  validation error; an invalidated dose → `NOT_FOUND`; an Ended prescription's past dose can be
  logged; a voided prescription's dose → error, and its existing log can't be corrected; a dose
  logged early and then left after a back-dated Stop can still be corrected, an unlogged one after
  the stop can't be logged; same status with a different note → `CONFLICT`; an
  archived pet's dose → `NOT_FOUND`; another owner's dose → `NOT_FOUND`; the day boundary is the
  prescription's zone, not UTC.
- **Correct (criterion 2):** Taken → Skipped and Skipped → Taken update the result and bump the
  version; a `change_log` row with field names only (no note or status text); stale version →
  `CONFLICT`; nothing changed → no new version; clearing the note works; there's no way to remove
  a log.
- **Stop (criterion 3):** stop now: future doses invalidated, their reminders cancelled on the next
  pass, past logs listed and unchanged; stop yesterday 09:00: unlogged doses from 09:00 yesterday
  on (past and future) invalidated, a logged 20:00 dose yesterday kept, the 08:00 dose before the
  stop kept and still loggable; a dose exactly at the stop time is invalidated; lifecycle
  `STOPPED`, `stoppedAt` set, `schedule_version` and record version bumped, one change-log row;
  future, before-start, nonexistent (gap) and repeated-without-choice times → field errors; the
  repeated choice picks the right instant; Planned, Ended, already stopped, voided → validation
  error; stale version → `CONFLICT`.
- **After Stop:** the next reminder pass creates no doses; `hasDailySchedule` false when it was
  the only one; a notification for an invalidated dose reads unavailable; a notification for a
  pre-stop dose still opens it.
- **Reminders and logging:** logging a dose cancels its pending reminder on the next pass; the
  dose before it keeps the right `expiresAt`; an `AVAILABLE` reminder stays in the inbox; a
  reminder never creates a log (no code path writes `dose_logs` except `log`/`correct`).
- **Generator:** a logged future dose survives a zone change and the new version doesn't duplicate
  its instant; an unlogged one is replaced as before.
- **List:** newest first with ID tiebreak; page 20 / max 100; cursor; tomorrow's doses not listed;
  invalidated doses not listed; `actionable` per rule.
- **Schema:** 0009 CHECKs (status, note length and blank, version, ISO `acted_at`), the unique
  log per dose, the composite FK, `change_log` accepting `dose_log` and keeping its rows.
- **Core:** lifecycle with `stoppedAt`; `normalizeDoseNote`; `checkStopTime` table including both
  daylight-saving cases.

## Left to the builder

File split inside `src/data/doses/`; query shapes; the exact ISO CHECK expression;
how the core finds the second instant of a repeated time; cursor encoding; error wording beyond
what's written here.

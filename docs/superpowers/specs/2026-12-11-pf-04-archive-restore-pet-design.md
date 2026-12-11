# PF-04 — Archive and restore a pet

Date: 11 Dec 2026 · Status: approved 11 Dec 2026 · Ticket: PF-04 · Branch: `PF-04-archive-restore-pet` ·
Spec: `docs/spec/epics/PF.md` (PF-04), `docs/spec/00-overview.md` (shared requirement 7: archive
preserves history, hides from active selectors, cancels pending source reminders, and is blocked by
upcoming Planned appointments), `docs/design/erd-and-flows.md` §12 (pet archive flowchart: keep a
suppression flag on the source schedules so an ordinary scheduler tick can't recreate canceled
reminders after a restore), `docs/decisions.md` (4 Dec 2026: restore keeps reminders off until the
owner recreates them, which needs a new `schedule_version`; 11 Dec 2026: D-ERD-2, any Planned visit
blocks archiving).

## Intent

An owner whose pet has died, been rehomed, or is no longer in their care can take it out of their
everyday lists without losing its history. Archiving stops every reminder for that pet. If the owner
archived by mistake, or the pet comes back, a restore puts the pet back in the lists, and the owner
then decides, with one explicit tap, whether its reminders start again. A visit is never left
unresolved: a pet with Planned visits can't be archived until the owner records what happened or
cancels them.

## Goals

- `pets.archive({ id, version })`: archives an active pet, blocked by any Planned visit of that pet.
- `pets.restore({ id, version })`: restores an archived pet; its reminders stay off.
- `pets.resumeReminders(id)`: the owner's explicit "Turn reminders back on" for one pet. It turns
  back on every reminder the archive turned off, as new schedule versions, future reminders only.
- `pets.list({ archived: true })`: the owner's archived pets, for an "Archived pets" screen.
- Every `Pet` carries a derived `remindersOff: boolean`, so the screen knows when to offer
  "Turn reminders back on".

## Non-goals

- No archive reason (deceased, rehomed, …). The user chose one neutral Archive action (11 Dec 2026).
- No per-record reminder switch for vaccines, prescriptions or appointments. The user chose one
  per-pet action (11 Dec 2026). Custom reminders keep their own switch (RM-03).
- No change to a prescription's lifecycle: archiving doesn't stop it. Its future doses pause while
  the pet is archived (existing rule) and are generated again after a restore. Stopping it
  automatically would be a cross-feature effect the owner didn't ask for (shared requirement 8).
- No catch-up reminders after a restore. Overdue care simply shows as overdue on Care Due.
- Inventory: it doesn't exist yet. The PF spec's "archive does not delete shared household
  inventory items" is a rule for IN-01 to keep.
- No screens: they are `PF-04-APP`, a new row in `docs/backlog.csv`.
- The API is parked and isn't changed.

## Anti-goals

- An archived pet's history disappearing or becoming editable.
- Reminders for an archived pet firing, or coming back after a restore without the owner asking.
- A Planned visit stranded on an archived pet, where its outcome can no longer be recorded.

## What exists today (no change needed)

- `pets.archived_at` and `pets.version` (migration 0001); `reminder_schedules.suppressed_by_archive`
  (0006). **No migration.**
- Reads keep an archived pet's history: `timeline.list`, `medical`, `vaccines`, `prescriptions` and
  `appointments` lists and gets accept archived pets. Every write to an archived pet's records is
  `NOT_FOUND` (`readActivePet`, `readEditableCareRecord`, `readActiveAppointment`).
- Selectors skip archived pets: `pets.list`, `selected()` (falls back to the oldest active pet),
  `select()` (`NOT_FOUND`), Care Due (including its dose rows), the inbox (`list`, `unreadCount`,
  `open`). `doses.listForPrescription` deliberately still lists an archived pet's doses: that is
  history, and it stays readable.
- Every reminder source adapter skips archived pets. The reminder pass marks an archived pet's
  waiting (`PENDING`) occurrences `SUPPRESSED` and flags their schedule (`retireRows`), and flags
  every custom schedule of an archived pet (`suppressArchivedCustom`). Flagged schedules get no new
  occurrences. A shown (`AVAILABLE`) or given-up (`SUPPRESSED`) occurrence key is never re-created,
  in any schedule version.
- The reminder runner runs a pass after any write that declares a table in `WATCHED_TABLES`
  (`pets` is one). A write declaring only `reminder_schedules` / `reminder_occurrences` is treated
  as the pass's own and starts no pass.
- `customReminders.setEnabled` already does "recreate after restore" for one custom reminder: it
  clears the flag, bumps `schedule_version`, and cancels the schedule's future `SUPPRESSED` rows.

## Approaches

- **A. The archive flags the pet's schedules; the reminder pass handles the occurrences (chosen by
  the user, 11 Dec 2026).** The archive's write flags every reminder schedule of the pet. The pass,
  which already owns occurrence states and the phone's notifications, suppresses waiting reminders
  on its next run. Restore touches no reminders. "Turn reminders back on" does what
  `customReminders.setEnabled` does after a restore, for every flagged schedule of the pet.
- B. The archive also suppresses occurrences in its own write. The database would be right one pass
  sooner, but it duplicates the pass's rules (for example custom occurrences whose trigger passed
  go to delivery, not suppression), and the notifications still wait for the pass. Rejected.
- A pet-level "reminders paused" column. Rejected: the 4 Dec decision and the engine keep the flag on
  each schedule.

## Design

### Why the archive flags schedules itself

Today a care schedule (vaccine, prescription, appointment) is flagged only when the pass finds one of
its occurrences still `PENDING`. A schedule with nothing waiting at the time of the archive stays
unflagged, so after a restore its next reminders would come back without the owner asking. And a
source the pass hasn't planned anything for yet has no schedule row at all (for example a
fixed-daily prescription that starts more than 14 days out): after a restore the pass would create
an unflagged schedule for it. The archive's write closes both gaps: it flags every existing schedule
of the pet, and creates a flagged schedule for every source that can still remind and has none.

### Sources that can still remind

Used by the archive (which sources get a flagged schedule created) and by `remindersOff`. Status
only, no dates:

- a vaccination whose care record is `ACTIVE` and has an unfulfilled due item;
- a prescription whose care record is `ACTIVE`, `FIXED_DAILY` and not stopped;
- a custom reminder with `enabled = 1`.

Appointments never count: the archive is refused while any visit is Planned, and only Planned
visits remind. Dates are ignored on purpose (my call): a prescription whose end date passed, or a
one-off custom reminder already in the past, still counts, so the button can show and bring nothing
back. Repeating the adapters' date rules in a pet query would cost more than that rare no-op tap.

### `pets.archive({ id, version })`

One write declaring `pets`, `appointments`, `reminder_schedules`, `change_log`, with one clock
reading. Declaring `pets` starts a reminder pass, which suppresses the waiting reminders and
cancels their notifications on the phone:

1. Shape: `id` a UUID and `version` a positive integer, else `VALIDATION_FAILED` (same parser style
   as `pets.update`).
2. Read the owner's pet by id, archived or not. Unknown, malformed or another owner's → `NOT_FOUND`.
3. Already archived → return it unchanged, whatever `version` says (a retry after success).
4. `version` differs → `CONFLICT` with `details.current` (the pet), message
   "This pet was changed elsewhere. Review the latest version and try again." (the existing
   `CONFLICT_MESSAGE`).
5. Planned visits of this pet, any start time (D-ERD-2) → `ARCHIVE_BLOCKED`, nothing written.
   `details.appointments` lists each one as `{ id, title, localStartDate, localStartTime, timeZone,
   needsUpdate }` (`needsUpdate` = it starts at or before now, AP-02's Needs Update rule), ordered by
   `starts_at_utc` then `id`, all of them (no paging: a pet's Planned visits are few, and the owner
   must see every one). Message: "This pet has planned visits. Record what happened or cancel them,
   then archive the pet."
6. `UPDATE pets SET archived_at = now, version = version + 1, updated_at = now WHERE owner_id AND id
   AND version = ? AND archived_at IS NULL`.
7. Flag every reminder schedule of the pet: `suppressed_by_archive = 1, version = version + 1,
   updated_at = now` where it is `0` and the schedule's source (a `care_records` row or a
   `custom_reminders` row) belongs to this pet. A schedule's `schedule_version` doesn't change here.
   Then insert a schedule with `suppressed_by_archive = 1` (`schedule_version = 1`, `enabled = 1`)
   for each source of the pet that can still remind and has no schedule yet. The pass's
   find-or-create then finds it flagged and plans nothing.
8. `change_log`: `pet.archived`, entity `pet`, fields `['archivedAt']`.

The visit check and the archive run in the same write transaction, and writes on the phone run one
at a time, so a visit created "at the same time" either exists before the check (archive blocked) or
comes after the archive (its create gets `NOT_FOUND`, the existing rule).

`ARCHIVE_BLOCKED` is a new code in `@pawcare/core`'s `ErrorCode`, with a `data/errors.ts` helper.
Adding a code changes nothing in the parked API.

### `pets.restore({ id, version })`

One write over `pets`, `change_log`:

1. Shape as in archive. Unknown, malformed or another owner's → `NOT_FOUND`.
2. Already active → return it unchanged, whatever `version` says.
3. `version` differs → `CONFLICT` with `details.current`.
4. `archived_at = NULL, version = version + 1, updated_at = now`.
5. `change_log`: `pet.restored`, fields `['archivedAt']`.

No reminder change: schedules stay flagged, so they stay off through every pass. The restored pet
isn't selected; `selected()` keeps its existing rule. Doses come back on their own: the dose
generator treats the prescription as eligible again and fills the next 14 days, future only.

### `pets.resumeReminders(id)`

The owner's explicit "Turn reminders back on". One write declaring `pets`, `reminder_schedules`,
`reminder_occurrences`, `change_log`. It changes no `pets` row, but declaring `pets` is what starts
a reminder pass straight away (otherwise the runner takes the write for the pass's own and the
notifications wait for the next timer), and it refreshes screens showing `remindersOff`:

1. An archived, unknown, malformed or another owner's pet → `NOT_FOUND` (reminders of an archived
   pet can't start; restore first).
2. No flagged schedule for the pet → return the pet unchanged (a retry after success).
3. For each flagged schedule of the pet: `suppressed_by_archive = 0, schedule_version =
   schedule_version + 1, version = version + 1, updated_at = now`. Its occurrences suppressed
   since the archive (`updated_at` at or after the schedule's `updated_at` while flagged, which is
   when it was turned off) become `CANCELED`, so their keys can be planned again; a reminder given up
   before the archive (for example by the 24-hour outage rule) stays given up (added after the final
   review, 11 Dec 2026):
   - vaccine and prescription schedules: all of them, past included. A vaccine reminder whose time
     passed while the pet was archived, for a due date still ahead, then arrives late by the
     existing rule (`vaccine-source.ts`): at the next date-only delivery time (09:00 owner time by
     default), or at once if that would fall after the due date (corrected during implementation,
     11 Dec 2026; the draft said "at once"); a past dose gets nothing (prescriptions have
     no late reminder). My call: an owner who turns reminders back on expects one for a vaccination
     that is still coming up.
   - custom schedules: only those with a trigger after now, as `customReminders.setEnabled` does,
     so an old custom alert is never delivered late.
4. `change_log`: `pet.reminders_resumed`, entity `pet`, fields `['remindersOff']`. One row for the
   pet, not one per schedule.
5. Return the pet (`remindersOff: false`).

No version check: it changes no pet field, and doing it twice is harmless. A custom reminder the owner
had switched off (`enabled = 0`) stays off: this undoes the archive only. The next pass creates only
future reminders for each source that is still eligible (a voided, stopped or fulfilled source stays
quiet by its own rules).

### `remindersOff` on `Pet`

`true` when any reminder schedule of the pet has `suppressed_by_archive = 1` and its source can
still remind (above). Every pet read
(`get`, `list`, `selected`, `select`, `create`, `update`, `archive`, `restore`,
`resumeReminders`) returns it. While a pet is archived it is `true` as soon as the archive commits
(step 7). The screen offers "Turn reminders back on" for an active pet with `remindersOff: true`.
Screens that show it watch `['pets', 'reminder_schedules']`.

### `pets.list({ archived?: boolean, limit?, cursor? })`

`archived: true` lists only archived pets; omitted or `false` keeps today's active-only list.
Same order (`id`) and paging (default 20, max 100).

### Change to custom reminders' status (none)

`customReminders` already shows `offReason: 'PET_ARCHIVED'` while a schedule is flagged, and
`setEnabled(true)` still clears it for one reminder. Both stay as they are.

## Tests (mapped to the story)

- Archive with no Planned visits: the pet leaves `pets.list` and `selected()`; the timeline and the
  medical, vaccine, prescription and appointment lists still return its records; every schedule of
  the pet is flagged, including one with no `PENDING` row; a prescription starting more than 14 days
  out gets a flagged schedule and no reminders after a restore and passes; a voided vaccination gets
  no new schedule; after a reminder pass, `PENDING` rows of all four kinds are `SUPPRESSED`; the
  inbox and Care Due hide the pet; `doses.listForPrescription` still lists its doses.
- Blocked: one upcoming Planned visit; one past Planned visit (Needs Update, D-ERD-2); several
  listed by start then id with `needsUpdate`; Completed, Missed and Canceled visits don't block;
  nothing written when blocked.
- Restore: back in `pets.list`, not selected; reminders stay off across several passes;
  `remindersOff` stays `true`; future doses come back after a pass.
- Resume: new `schedule_version` per flagged schedule; suppressed rows `CANCELED` by the rule
  above; the write starts a reminder pass (runner test); a vaccine reminder that passed during the
  archive arrives late when its due date is still ahead; no past dose or past custom alert is
  delivered; an owner-disabled custom reminder stays off; archived pet → `NOT_FOUND`; second call
  is a no-op.
- `remindersOff`: `false` for a never-archived pet; `true` after archive and restore with a live
  source; `false` after restore when every source is dead (voided, stopped, fulfilled);
  `false` after resume.
- Edge cases: a visit created after the archive is `NOT_FOUND`; archive and restore retries return
  the pet unchanged; stale `version` → `CONFLICT` with `details.current`; overdue care shows as
  overdue after a restore with no reminder for what was missed.
- Shared: another owner's pet, malformed or unknown id → `NOT_FOUND`; change log field names only;
  `pets.list({ archived: true })` pages and orders like the active list.

## Left to the builder

- File layout inside `src/data/pets` (for example a `pet-archive.ts` beside `pet-repository.ts`).
- How `remindersOff` is computed in the pet query (an `EXISTS` sub-query over both source kinds is
  expected).
- Test fixture design.

## Documentation

- `apps/mobile/AGENTS.md`: the new methods, `remindersOff`, `ARCHIVE_BLOCKED` and its details, and
  the watched tables.
- `docs/decisions.md`: a PF-04 entry recording the user's choices (11 Dec 2026).
- `docs/backlog.csv`: PF-04 → In Review when done; new `PF-04-APP` row (archive and restore screens,
  the blocked sheet with links to the visits, "Archived pets", "Turn reminders back on").

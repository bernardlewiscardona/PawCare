# AP-05 — Record appointment outcomes

Date: 10 Dec 2026 · Status: approved 10 Dec 2026 · Ticket: AP-05 · Branch: `AP-05-record-outcomes` (from
`AP-04-cancel-appointment`) · Spec: `docs/spec/epics/AP.md` (AP-05),
`docs/superpowers/specs/2026-12-10-ap-04-cancel-appointment-design.md` (refusal order, messages),
`docs/superpowers/specs/2026-12-09-rm-02-ap-appointment-reminders-design.md` (reminders follow the
visit), `docs/design/erd-review.md` items 10 and 12

## Intent

Once a visit has happened (or not), the owner marks it Completed or Missed, so the diary says what
actually happened. Completed visits are what the health timeline will show (`MR-03-AP`), and after
one the owner can write down what the vet said as a medical event linked to that visit. PawCare
never decides attendance by itself. This ticket delivers the data layer and contract; the outcome
sheet, the Completed/Missed visit screens and the "Add notes from this visit" entry are
`AP-05-APP`.

## Goals

- `appointments.recordOutcome({ id, version, outcome })`, `outcome` `'COMPLETED' | 'MISSED'`: a
  Planned visit whose start is now or earlier gets that outcome, the owner as actor and the time it
  was recorded, once.
- A medical event can be linked to a Completed visit of the same pet:
  `medical.create({ ..., appointmentId })`. `MedicalEvent` gains `appointmentId: string | null`, so
  the timeline (which carries the whole `MedicalEvent`) can label it as notes from a visit, not a
  second appointment.
- Migration 0013: `medical_events.appointment_id`, tied to the same owner and pet as the visit,
  only to a Completed visit, and fixed once set.
- Contract notes in `apps/mobile/AGENTS.md`, a decision entry in `docs/decisions.md`, the backlog
  (AP-05 → In Review, plus an `AP-05-APP` row).

## Non-goals

- The appointment item on the health timeline: `MR-03-AP` (depends on AP-05) adds it.
- Reminder code. The appointment reminder source only wants Planned visits and `appointments` is a
  watched table, so the next reminder pass cancels the visit's pending reminder, as for AP-04. A
  reminder already delivered stays in the inbox; opening it reports the source unavailable (the
  open check needs `status = 'PLANNED'`).
- Correcting an outcome (deferred by the spec: terminal visits are read-only in v1).
- Linking an existing medical event to a visit, moving a link, or removing one.
- Listing a visit's linked medical events (`medical.listForAppointment` or similar). Nothing in
  AP-05's ACs reads them back from the visit side; `MR-03-AP` or `AP-05-APP` add it if a screen
  needs it.
- Any change to the parked API.

## Anti-goals

- Never infer attendance: no outcome from elapsed time, reminder taps or anything else but the
  owner's explicit choice.
- Completing a visit creates no medical event and no clinical finding on its own.
- No outcome before the visit's start, and no silent overwrite of an outcome or of a visit the
  owner wasn't looking at (stale version).
- No health text in the change log: field names only.

## Approaches

The outcome itself has one sensible shape: a dedicated `recordOutcome` in the appointment
repository, built like AP-04's `cancel` (checks in a read, again inside the write, version-guarded
update). Folding it into `update` was dropped for the reason AP-04 gave (status is kept out of
edits).

For the linked medical event the user chose **A: `medical.create` takes an optional
`appointmentId`**. It reuses MR-01's checks, date rules and change log, and matches the spec's
"create a linked medical event through MR-01". The link is set at creation and never changes.
Dropped:

- B, `appointments.addMedicalEvent(appointmentId, details)`: a second way to create a medical
  event that would repeat or wrap MR-01's input checks.
- C, create then link with a separate call: two writes, a half-linked state in between, and a link
  that can change, which is more to guard and test.

The user also chose to keep the link in AP-05 rather than split it into a subtask, so AP-05 can be
Done with all its ACs except the timeline item (already split into `MR-03-AP`).

## Design

### `recordOutcome({ id, version, outcome })`

Input: unknown keys and wrong types are `VALIDATION_FAILED` (shape), as in `cancel`. `outcome`
must be `'COMPLETED'` or `'MISSED'`; anything else is a shape error on `outcome`.

Order of checks (each with `details.current` where it is a `CONFLICT`):

1. An unknown, malformed or another owner's ID, or a visit of an archived pet → `NOT_FOUND`
   (archived history is read-only, as in AP-03/AP-04; see D-ERD-2 below).
2. **Already has this outcome** → the visit as stored, no write, whatever `version` it carries. A
   double tap or a retry after a lost answer is safe.
3. Already has the other outcome → `CONFLICT`: "This visit is already marked Completed, so its
   outcome can't be changed." (or Missed).
4. Canceled → `CONFLICT`: "This visit was canceled, so no outcome can be recorded."
5. Stale `version` → `CONFLICT` with AP-03's message "This visit was changed elsewhere. Review the
   latest version and try again."
6. Start still in the future (`startsAt > now`) → `VALIDATION_FAILED` with `fields.outcome`: "You
   can record what happened once the visit has started." At or after the start is allowed: a visit
   in Needs Update is exactly that. Cancel stays available before the start (AP-04).

Steps 1–6 run first in a read, so a refusal or a repeat wakes no watchers, then again inside the
write: a cancel, an edit or the other outcome may land in between ("completion racing
cancellation"). One clock reading per call.

Write (one `db.write` over `care_records`, `appointments`, `change_log`):

1. `care_records`: `version + 1`, `updated_at = now`, guarded by `version = ?` (0 rows is the
   stale `CONFLICT`; unreachable after the re-check, kept as a safety net as in `update`).
2. `appointments`: `status = outcome`, `outcome_recorded_at = now`, `outcome_actor_id = ownerId`.
   The existing CHECK (migration 0012) requires both for Completed and Missed.
   `schedule_version` is unchanged.
3. `change_log`: action `appointment.completed` or `appointment.missed`, the new entity version,
   fields `['status', 'outcomeRecordedAt']` (changed after the final review, so the stored columns
   the write sets are named, as `cancel` names `cancelReason`).
4. Return the visit as read back: the new `status`, `outcomeRecordedAt`, the new `version`.

`Appointment.outcomeRecordedAt` already exists (`null` until now). The actor is stored, not added
to `Appointment`: there is one owner in release 1, so there is nothing to show; it is there for
AUTH-01's upload and shared caregivers later (erd-review item 10).

### Linked medical event

`CreateMedicalEventInput` gains `appointmentId?: string`. Checks, in MR-01's order:

1. Shape: `appointmentId` must be a string when present (unknown keys stay shape errors).
2. The pet: archived, unknown or another owner's → `NOT_FOUND` (unchanged).
3. The visit: unknown, malformed or another owner's ID → `NOT_FOUND` (an ID alone is never
   authorization, and existence isn't leaked). A visit of another pet, or one that isn't
   Completed, → `VALIDATION_FAILED` with `fields.appointmentId`: "Choose a completed visit for this
   pet."
4. MR-01's field rules and the before-birth confirmation, unchanged.

The event's `occurrenceDate`, type, title, notes and provider are the owner's, under MR-01's rules
(the screen may prefill the visit's local date and provider). **The user chose: any event type is
allowed on a linked event, `VISIT` included.** The spec's "label its type so the two distinct items
are not mistaken for duplicated appointments" is met by `appointmentId`: the timeline (`MR-03-AP`)
and the screens (`AP-05-APP`, `MR-03-APP`) mark a linked event as notes from that visit (for
example "Notes from Annual check-up · 4 Dec"), so it never reads as a second appointment. No field
rule or CHECK restricts the type. Several events may link to one visit
(say a diagnosis and a procedure). The change log adds `'appointmentId'` to the created fields
when set. `update` does not accept `appointmentId` (a shape error: the link is fixed), and voiding
an event keeps its link. `get`, `listForPet` and the timeline return `appointmentId`.

### Migration 0013 (`medical-event-appointment`)

SQLite can't add a multi-column foreign key to an existing table, so `medical_events` is rebuilt
with the same columns and checks plus:

- `appointment_id TEXT` (nullable), with
  `FOREIGN KEY (owner_id, pet_id, appointment_id) REFERENCES appointments (owner_id, pet_id, record_id)`
  (the target is already `UNIQUE` since 0012), so a link can't cross owners or pets.
- An index on `(owner_id, pet_id, appointment_id)`, the foreign key's columns, as PostgreSQL has.
- A `BEFORE INSERT` trigger that aborts when `appointment_id` is set and that visit isn't
  `COMPLETED`, and a `BEFORE UPDATE OF appointment_id` trigger that aborts when it changes: the
  database backs the repository's rules (erd-review item 12). Completed visits are read-only, so a
  link can't later point at a visit that is no longer Completed.

Existing rows are copied with `appointment_id = NULL`. Schema tests cover the rebuild (data kept,
checks still enforced) and each new rule.

### D-ERD-2 (open)

Archiving isn't built yet (PF-04). Until it is decided, a visit of an archived pet is `NOT_FOUND`
for `recordOutcome`, as for edit and cancel. `list` still shows an archived pet's Needs Update
visits, so `AP-05-APP` must hide the outcome action for them (the pet's `archivedAt` tells it).
Archiving doesn't exist yet, so this can't happen today. Note for PF-04: the decision's proposal (block
archive on any Planned visit) is what keeps a Needs Update visit from being stuck.

## Tests (each AC and edge case)

- AC1: a Needs Update visit marked Completed, and one marked Missed: status, `outcomeRecordedAt`,
  `outcome_actor_id` (raw row), `version + 1`, one change-log entry with field names only; it
  leaves Needs Update and appears in History (filters `COMPLETED`, `MISSED`). Through the reminder
  pass, its pending reminder is canceled; a delivered one opens as unavailable. A repeat with the
  same outcome writes nothing and returns the stored visit (also with an old version).
- AC2: a visit starting in the future → `VALIDATION_FAILED` on `outcome`, nothing written; at
  exactly the start → allowed; cancel still works on the future visit.
- AC3: out of scope here (`MR-03-AP`); the outcome is readable through `get` and `list`.
- AC4: `medical.create` with the `appointmentId` of a Completed visit of the same pet links it;
  `get`, `listForPet` and the timeline return it; the visit itself is unchanged (no medical event
  appears from completing). Refused: Planned, Missed and Canceled visits, another pet's visit
  (`VALIDATION_FAILED`), unknown or another owner's visit (`NOT_FOUND`). `update` with
  `appointmentId` → shape error. Two events can link to one visit. Voiding keeps the link.
- Edge cases:
  - the other outcome, Canceled → `CONFLICT` naming the state; stale `version` → `CONFLICT`;
  - a cancel, edit or the other outcome landing between the read and the write → the matching
    `CONFLICT`;
  - an archived pet's visit, another owner's, unknown or malformed ID → `NOT_FOUND`;
  - shape errors (unknown key, `outcome: 'CANCELED'`, wrong types);
  - a Completed or Missed visit can't be edited or canceled (existing refusals);
  - nothing is completed by time passing (a past visit stays Needs Update).
- Migration: existing medical events survive 0013 unlinked; the foreign key refuses another pet's
  or owner's visit; the triggers refuse a non-Completed visit and a changed link.

## Our calls (for the user to check)

- A repeat of the same outcome returns the visit unchanged before the version is checked, as AP-04
  does for cancel.
- The messages above, and the future-start refusal as `VALIDATION_FAILED` on `outcome` (a rule the
  owner can act on by waiting, not a conflict with someone else's change).
- The actor is stored but not added to `Appointment`.
- An archived pet's visit is `NOT_FOUND` until D-ERD-2 is decided.
- A linked medical event's date is the owner's, not forced to the visit's date.
- A visit can have several linked medical events; voiding one keeps its link.
- No way to read a visit's linked events from the visit yet.

## Left to the builder

- File names (for example `appointment-outcome.test.ts`, `schema-0013.test.ts`) and where the
  outcome input parser lives.
- How the rebuild keeps foreign keys valid while it runs (copy, drop, rename inside the migration's
  write).

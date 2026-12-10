# AP-04 — Cancel a recorded appointment

Date: 10 Dec 2026 · Status: approved 10 Dec 2026 · Ticket: AP-04 · Branch: `AP-04-cancel-appointment` ·
Spec: `docs/spec/epics/AP.md` (AP-04), `docs/superpowers/specs/2026-12-10-ap-03-edit-appointment-design.md`
(refusal order and messages), `docs/superpowers/specs/2026-12-09-rm-02-ap-appointment-reminders-design.md`
(reminders follow the visit)

## Intent

When a visit is no longer happening, the owner cancels it in their diary, so it stops showing as
upcoming and stops reminding them. The entry and the reason stay in History. It is next in the
delivery order after AP-03. This ticket delivers the data layer and contract; the Cancel sheet
and the Canceled visit screen are `AP-04-APP`.

## Goals

- `appointments.cancel({ id, version, reason? })`: a Planned visit (Upcoming or Needs Update)
  becomes Canceled, with an optional reason of up to 500 characters. There is no cutoff before or
  after the start (decision "Appointment changes").
- `canceledAt` on `Appointment`: when the visit was canceled, `null` unless Canceled.
- `APPOINTMENT_CANCELED_MESSAGE` in `@pawcare/core`: "This cancels the diary entry only. Contact
  your clinic separately".
- Contract notes in `apps/mobile/AGENTS.md`, a decision entry in `docs/decisions.md`, and the
  backlog (AP-04 → In Review, plus an `AP-04-APP` row).

## Non-goals

- Reminder code. The appointment reminder source only wants Planned visits, and `appointments` is
  a watched table, so the next reminder pass cancels a canceled visit's pending reminder
  (RM-02-AP). A reminder already delivered stays in the inbox; opening it returns
  `source.available: false`, since the open check needs `status = 'PLANNED'` (RM-04 decision 5:
  the list doesn't check sources, opening does).
- A migration. `status = 'CANCELED'` and `cancel_reason` (with its CHECK) exist since migration
  0012.
- Reopening a canceled visit (not in v1: the owner records a new one).
- Any change to the parked API.
- Screens and the demo store (`AP-04-APP`).

## Anti-goals

- Nothing that suggests the clinic was told: no notification, message or external cancellation.
- No cancel of a Completed or Missed visit, and no silent cancel of a visit the owner wasn't
  looking at (stale version).
- No health text in the change log: the reason is never logged, only the field name.

## Approaches

1. **A dedicated `cancel` in the appointment repository, following `medical.void` (chosen).** One
   write changes the record and its change-log entry together, with the state checked again
   inside the write.
2. Cancel through `update` with a status field: dropped. AP-03 keeps status out of edits on
   purpose, and an edit brings field validation, overlap warnings and the "updates your diary
   only" message, none of which fit a cancel.
3. A general status change shared with AP-05: dropped. Outcomes have their own rules (only after
   the start, the actor is stored, the timeline consumes them); designing for them now would be
   guessing.

The user chose, for the "Canceled on" date shown on a Canceled visit: **derive it from the
record's `care_records.updated_at`**, rather than adding a `canceled_at` column (a migration, and
a phone column the parked server schema doesn't have) or reading the change log (display would
depend on the audit log). Canceled visits are read-only, so nothing moves that time afterwards.

## Design

### Input

`cancel({ id, version, reason? })`. Unknown keys and wrong types are `VALIDATION_FAILED` (shape),
as in `update`. `reason` is trimmed; a missing, `null` or blank reason is stored as `null`.

### Order of checks

Shape → `NOT_FOUND` → already Canceled → `CONFLICT` → reason.

1. An unknown, malformed or another owner's ID, or a visit of an archived pet → `NOT_FOUND`
   (archived history is read-only, as in AP-03).
2. **Already Canceled** → the visit as stored, with no write, whatever `version` and `reason` the
   request carries. A repeated cancel (double tap, retry after a lost answer) returns the canceled
   result and does nothing twice.
3. Completed or Missed → `CONFLICT` with the visit in `details.current` and its status in the
   message: "This visit is already marked Completed, so it can't be canceled." (or "Missed").
4. Stale `version` → `CONFLICT` with `details.current`, AP-03's message "This visit was changed
   elsewhere. Review the latest version and try again."
5. `reason` over 500 characters → `VALIDATION_FAILED` with `fields.reason`.

Steps 1–5 run first in a read, so a refusal or an already-canceled visit wakes no watchers, then
again inside the write (an outcome or edit may land in between: "simultaneous outcome/cancel").

### Write (one `db.write` over `care_records`, `appointments`, `change_log`)

1. `care_records`: `version + 1`, `updated_at = now`, guarded by `version = ?`; 0 rows → the stale
   `CONFLICT`. `occurrence_date` is unchanged.
2. `appointments`: `status = 'CANCELED'`, `cancel_reason`. `schedule_version` is unchanged: the
   reminder source drops the visit by status.
3. `change_log`: action `appointment.canceled`, the new entity version, fields `['status']`, plus
   `'cancelReason'` when a reason was given.
4. Return the visit as read back: `status: 'CANCELED'`, `cancelReason`, `canceledAt`, the new
   `version`.

### `canceledAt`

`toAppointment` sets `canceledAt = updatedAt` when `status` is `CANCELED`, otherwise `null`. Every
read (`get`, `list` History items, write results) carries it.

## Tests (each AC and edge case)

- AC1: a future Planned visit and a Needs Update visit each cancel, with and without a reason; the
  visit leaves Upcoming / Needs Update and appears in History (filter `CANCELED` too) with its
  reason and `canceledAt`; `version + 1`; one change-log entry with field names only. Through the
  reminder pass, the visit's pending reminder is canceled and no new one is added.
- AC2: `APPOINTMENT_CANCELED_MESSAGE` holds the exact spec text (core spec). The cancel writes
  nothing outside `care_records`, `appointments` and `change_log`.
- AC3: canceling an already Canceled visit returns it unchanged, with the old version, a different
  reason, and no new change-log entry; Completed and Missed → `CONFLICT` naming the status, with
  `details.current`, nothing written.
- Edge cases:
  - a reminder already delivered: it stays in the inbox, and `inbox.open` reports the source
    unavailable;
  - an outcome or edit landing between the read and the write → `CONFLICT` (stale or not Planned);
  - stale `version` → `CONFLICT`, nothing written;
  - an archived pet's visit, another owner's, unknown or malformed ID → `NOT_FOUND`;
  - reason: trimmed, blank stored as `null`, 500 characters accepted, 501 refused;
  - shape errors (unknown key, wrong types);
  - a canceled visit can't be edited (`update` → the existing not-Planned `CONFLICT`);
  - cancel after the start (Needs Update) is allowed: no cutoff.

## Our calls (for the user to check)

- The version is required, and the already-Canceled check comes before it, so a retry with the old
  version is still answered with the canceled visit.
- An archived pet's visit is `NOT_FOUND`, not cancelable.
- The Completed/Missed message wording above.
- A reason over 500 characters is refused (not cut); blank means no reason.
- The message constant keeps the spec's text verbatim, without a final full stop, as
  `APPOINTMENT_SAVED_MESSAGE` does.
- A delivered reminder of a canceled visit stays in the inbox until dismissed; cancel doesn't
  dismiss it.

## Left to the builder

- File names (for example `appointment-cancel.test.ts`) and where the cancel input parser lives
  (`appointment-input.ts` or its own file).
- The exact reason error text.

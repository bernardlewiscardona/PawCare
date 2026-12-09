# AP-03 — Edit or reschedule a diary appointment

Date: 10 Dec 2026 · Status: approved 10 Dec 2026 · Ticket: AP-03 · Branch: `AP-03-edit-appointment` ·
Spec: `docs/spec/epics/AP.md` (AP-03; AP-01 field rules and overlap warning),
`docs/superpowers/specs/2026-12-09-rm-02-ap-appointment-reminders-design.md` (reminders follow the
visit)

## Intent

When an owner's plans change, they correct or move a visit already in their diary, so the diary and
its reminder stay accurate. It is next in the delivery order, and AP-04, AP-05 and PF-04 build on
it. This ticket delivers the data layer and contract; the edit screen is `AP-03-APP`.

## Goals

- `appointments.update(input)`: a partial edit of a Planned visit (including one in Needs Update)
  that keeps its ID, with a version check.
- Moving a visit's start (a new date, time or zone) requires a future start; changing anything
  else keeps the stored start, even when it has passed.
- `APPOINTMENT_UPDATED_MESSAGE` in `@pawcare/core`: "This updates your diary only. Contact your
  clinic to arrange the change."
- Contract notes in `apps/mobile/AGENTS.md`, a decision entry, the backlog row (AP-03 → In Review,
  plus an `AP-03-APP` row).

## Non-goals

- Reminder code. The reminder key holds the start, and `appointments` is a watched table, so the
  reminder pass retires a moved visit's reminder and schedules the new one. A visit whose start has
  passed is never reminded, so editing its details regenerates nothing (RM-02-AP).
- A migration: `appointments.schedule_version` already exists.
- Changing the pet: it is fixed after creation (cancel and re-create, AP-04).
- Edit screens, the reload/review UI, the success message on screen (`AP-03-APP`).

## Anti-goals

- Nothing that suggests the clinic was told, asked or checked: no availability, no approval, no
  cutoff.
- No silent overwrite of a newer version.
- No edits to Completed, Canceled or Missed visits.

## Approaches

1. **Partial update in the existing repository, as MR-04 does for medical events (chosen).** The
   input carries `id`, `version` and only the changed fields; each sent field is re-checked, and
   only a moved start must be in the future.
2. Full-form replacement: dropped. A Needs Update visit's unchanged past start would fail the
   future-start rule unless every field were compared with the stored visit anyway, which is
   approach 1 with a larger input; it would also differ from every other edit in the data layer.

The user chose, for "changing the visit time": **start date, start time or time zone counts;
duration is a detail.** A past visit's length can be corrected without moving it. Making duration
count would force a Needs Update visit into the future just to fix its length.

## Design

### Input

`update({ id, version, title?, providerName?, providerContact?, location?, notes?, startDate?,
startTime?, timeZone?, durationMinutes?, repeated?, confirmOverlap? })`. Unknown keys and wrong
types are `VALIDATION_FAILED` (shape), as in `create`. `null` or blank clears `providerContact`,
`location` and `notes`; `title` and `providerName` cannot be cleared.

### Merge

- Start the merge from the stored visit. A text field counts as changed only when its normalized
  value differs.
- **The start moves** when the resulting local `startDate`, `startTime` or `timeZone` differs from
  the stored local date and time in the stored zone. Missing parts come from the stored visit (a new
  time alone keeps the stored date and zone). Then: the AP-01 rules (`checkAppointmentDate`,
  `appointmentInterval` with `repeated`) apply. The start must be in the future: a past date is
  reported on `startDate`, an earlier time today on `startTime`. Times skipped by a clock change are
  refused. `repeated` is required for a time that happens twice.
- **The start stays** otherwise: the stored instant is kept untouched, past or future, and no date
  rule runs on it.
- **Duration**: a changed `durationMinutes` (1–480) recomputes the end from the start, whether or not
  the start moved.
- Every field error is reported together in one `VALIDATION_FAILED`.
- Nothing changed: return the visit as stored, with no write and no version bump.

### Write (one `db.write` over `care_records`, `appointments`, `change_log`)

Error order: shape → `NOT_FOUND` → `CONFLICT` → field errors → overlap warning.

1. Re-read the visit inside the write. Unknown, another owner's, or an archived pet's visit →
   `NOT_FOUND` (same as other care-record edits).
2. Status other than `PLANNED` → `CONFLICT` with the current visit, message "This visit is no longer
   planned, so it can't be changed." (canceled or completed during the edit, AP-04/05).
3. `version` differs → `CONFLICT` with the current visit, message "This visit was changed elsewhere.
   Review the latest version and try again."
4. Merge and field rules (above).
5. If the start or end changed: the AP-01 overlap check against the pet's other Planned visits,
   **excluding this one**. → `CONFIRMATION_REQUIRED` with the same `warnings.startTime` and
   `overlaps`, then resend with `confirmOverlap: true`.
6. `care_records`: `version + 1`, `updated_at`, and `occurrence_date` = the new local start date in
   the visit's zone. Guarded by `version = ?`; 0 rows → the stale `CONFLICT`.
7. `appointments`: the changed columns; `schedule_version + 1` when the start moved (mirrors the
   server column; the reminder key doesn't depend on it).
8. `change_log`: action `appointment.updated`, the new entity version, only the changed field names
   (`title`, `providerName`, `providerContact`, `location`, `notes`, `startsAt`, `endsAt`,
   `timeZone`). A zone change with the same local time moves the instant, so it logs `startsAt`,
   `endsAt` and `timeZone`.
9. Return the visit as read back (latest details, `version`, `updatedAt`).

### Response lost after a successful edit

A retry with the old `version` gets the stale `CONFLICT` with the saved visit in `details.current`;
the app shows it to review. There are no request keys on the phone (CLAUDE.md).

## Tests (each AC and edge case)

- AC1: a Planned future visit and a Needs Update visit each keep their ID. The latest details,
  `version + 1` and a new `updatedAt` come back, with a change-log entry of only the changed fields.
- AC2: a moved start must be in the future: past date on `startDate`, earlier today on
  `startTime`, nonexistent DST time refused, ambiguous time needs `repeated`. A moved visit's
  `schedule_version` rises. Through the reminder pass, the old reminder is retired and one exists
  at the new start − lead. A Needs Update visit moved to the future returns to Upcoming and gets a
  reminder.
- AC3: notes, provider and location changes on a past Planned visit keep the past start. The
  reminder pass adds no reminder. The same holds for a duration change on a past visit (the end
  moves, the start doesn't).
- AC4: a stale `version` → `CONFLICT` with `details.current`, and nothing is written.
- Edge cases:
  - a visit canceled or completed meanwhile → `CONFLICT`;
  - an archived pet's visit, another owner's visit, unknown or malformed ID → `NOT_FOUND`;
  - an overlap after a time or duration change → `CONFIRMATION_REQUIRED`;
  - an edit that doesn't move the visit never warns about the overlap it already had;
  - the visit never overlaps itself;
  - `confirmOverlap: true` saves;
  - a zone change with the same local time moves the instant, and its `occurrence_date` follows the
    zone;
  - an empty or no-op edit writes nothing;
  - `title` cannot be cleared;
  - shape errors (unknown key, `petId` sent).

## Our calls (for the user to check)

- `petId` in the input is a shape error, not silently ignored.
- The two `CONFLICT` messages above.
- The overlap check runs only when the start or end moved.
- A no-op edit returns the stored visit without bumping the version.
- `schedule_version` rises only when the start moves, not for a duration-only change, because
  reminders depend on the start alone.

## Left to the builder

- File names (for example `appointment-update.test.ts`, an `appointment-update.ts` merge helper),
  and whether `normalizeAppointment` is split so that create and update share the field rules.

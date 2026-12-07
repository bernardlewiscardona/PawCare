# MR-04 — Correct or void a medical event

Date: 7 Dec 2026 · Status: approved 7 Dec 2026 · Ticket: MR-04 · Branch:
`MR-04-correct-void-medical-event` · Spec: `docs/spec/epics/MR.md` (MR-04), `docs/decisions.md`
(5 Dec 2026: MR-04 covers medical events only)

## Intent

An owner who entered a medical event wrongly can fix it, or void it with a reason, without the
diary silently losing its history. A voided event leaves the everyday views and stays readable
through "include voided". A stale edit never overwrites a newer one.

## Goals

- `medical.update` corrects an Active event of an active pet, with the version check.
- `medical.void` marks it Voided with a 1–500 character reason, with the version check.
- `medical.listForPet` takes `includeVoided` (default false). The timeline (MR-03) already reads
  `status` and needs no change.
- Every successful change bumps `version`, sets `updated_at`, and writes one `change_log` row in
  the same write.

## Non-goals

- **Vaccines and prescriptions.** The spec's note to apply the same behaviour to them is split into
  `VC-01-EDIT` (reopen the due item) and `VC-02-EDIT` (rebuild doses and reminders), per the 5 Dec
  2026 decision. MR-04 puts the shared void step in `care-records/care-record.ts` so they reuse it.
- **Reminders.** Medical events never generate reminders (`erd-review.md` item 18), so "void during
  reminder dispatch" and "opened from an old notification" don't apply to this story.
- **Attachments on a voided record.** MR-02 doesn't exist yet; it decides what a voided record's
  files do.
- **Screens.** Edit form, Void confirmation, "Show voided" toggle and the conflict review are the
  linked task `MR-04-APP`.
- **No migration.** Migration 0003 already has `version`, `status`, `void_reason` (CHECK: trimmed
  1–500) and `voided_at`.

## Anti-goals

- No permanent deletion (FN-02 only), and no un-void.
- No health text in `change_log`: field names only, never the reason or the edited values.

## Approaches

Only one fits. It follows the pattern pet editing (PF-03) already uses: a partial update with
`version`, a conditional `UPDATE … WHERE version = ?`, `CONFLICT` with the current record. The
alternatives were a separate correction table or record copies (append a new version and supersede
the old), and both go against the ERD: one `care_records` row per record, audit through
`change_log`, history derived rather than stored twice. A single `update` that also takes `status`
was rejected because void needs its own reason rule and its own log action, and VC-01-EDIT and
VC-02-EDIT will attach side effects to void only.

## Design (decided)

**Update:** `medical.update({ id, version, eventType?, title?, occurrenceDate?, notes?,
providerName?, confirmBeforeBirth? })`.

- A field not sent keeps its value; `null` clears `notes` or `providerName`. `eventType`, `title`
  and `occurrenceDate` can't be cleared. Unknown keys and wrong types are `VALIDATION_FAILED`, as in
  `create`.
- The pet can't change. A record on the wrong pet is voided and entered again on the right one.
- MR-01's field rules apply to every sent field, all failures in one `VALIDATION_FAILED`.
- The future-date rule and the "before birth? save anyway" warning (`CONFIRMATION_REQUIRED`, then
  `confirmBeforeBirth: true`) apply only when `occurrenceDate` changes, so editing the title of an
  older record never asks again.
- Nothing changed: return the record as it is (no version bump, no log) when `version` matches,
  otherwise `CONFLICT` (as `pets.update`).
- The `occurrence_date` is on `care_records`, which the timeline orders by (MR-03 decision, 7 Dec
  2026); the update writes it there in the same write.
- Log: `medical_event.updated` with the changed field names.

**Void:** `medical.void({ id, version, reason })`.

- The reason is trimmed and must be 1–500 characters: a new rule in `@pawcare/core`, so the API
  can share it later. Error is `VALIDATION_FAILED` on `reason`.
- Sets `status = 'VOIDED'`, `void_reason`, `voided_at` (now), bumps `version`.
- Log: `medical_event.voided` with fields `['status', 'voidReason']`.

**Refusals, in order:**

1. Malformed shape → `VALIDATION_FAILED`.
2. Malformed, unknown or another owner's ID, or a record whose pet is archived → `NOT_FOUND`
   (archived matches pet editing and VC-03: an archived pet's history is read-only).
3. Already voided → `CONFLICT` with the current record, for both update and void.
4. Stale `version` → `CONFLICT` with the current record.
5. Field rules → `VALIDATION_FAILED`, then the before-birth warning.

**List:** `listForPet(petId, { limit, cursor, includeVoided })` keeps the same order (date desc,
ID desc) and cursor rules; voided records appear only when asked, marked by their `status`.

## Calls Claude made (check these)

- Voiding can't be undone; a mistaken void is fixed by entering the event again (as Stop in VC-03).
- A voided record can't be edited.
- An archived pet's medical events can't be corrected or voided.
- The date rules only run when the date changes.

## Left to the builder

- The exact `CONFLICT` and error messages (follow `pets`' wording style).
- Whether the core reason rule is named `normalizeVoidReason` or similar.
- Adding `MR-04-APP` to `docs/backlog.csv`, and the story's `Status`.

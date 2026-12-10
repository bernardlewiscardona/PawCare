# VC-01-EDIT — Correct or void a vaccine and reopen the due date it closed

Date: 10 Dec 2026 · Status: approved 10 Dec 2026 · Ticket: VC-01-EDIT · Branch: `VC-01-EDIT-correct-vaccine` ·
Spec: `docs/spec/epics/MR.md` (MR-04 note: the same correction and void behaviour for vaccines),
`docs/spec/epics/VC.md` (VC-04 edge case: correcting or voiding a fulfilling administration
reopens the prior item in the same transaction, then only future alerts are regenerated),
`docs/decisions.md` (7 Dec 2026: reopening is VC-01-EDIT; record dates must update
`care_records.occurrence_date`), `docs/design/erd-and-flows.md` (Care constraints).

## Intent

An owner who entered a vaccine wrongly can fix it, or void it with a reason, without losing its
history. When the vaccine they fix or void is the one that closed an earlier due date, that due
date opens again in the same write, so Care Due, the due-date picker and reminders show it again.
A stale edit never overwrites a newer one.

## Goals

- `vaccines.update` corrects an Active vaccine of an active pet, with the version check: name,
  date, provider, batch label, next due date (add, change, clear), and which due date it closes
  (change, or reopen with `null`).
- `vaccines.void` marks it Voided with a 1–500 character reason, with the version check, and
  reopens the due date it closed in the same write.
- `vaccines.listForPet` takes `includeVoided` (default false), as `medical.listForPet` does.
- Every successful change bumps the record's `version`, sets `updated_at`, and writes its
  `change_log` rows in the same write.

## Non-goals

- **Prescriptions.** `VC-02-EDIT`.
- **Reminder code.** None is needed: the reminder runner already reconciles after any write to
  `vaccinations`, `vaccine_due_items` or `care_records`, and the vaccine source only wants open due
  dates of Active vaccines on pets that aren't archived. A delivered reminder key is never created
  again, so a reopened due date that already alerted doesn't alert twice; one still ahead gets its
  future alert. That is the spec's "regenerate only future alerts".
- **Screens.** Edit form, Void confirmation, "Show voided" toggle, the due-date choice on edit and
  the conflict review are the linked task `VC-01-EDIT-APP`.
- **No migration.** Migrations 0003 and 0004 already have `version`, `status`, `void_reason`,
  `voided_at`, and one-closure-per-vaccine (`UNIQUE (owner_id, pet_id,
  fulfilled_by_vaccination_id)`).

## Anti-goals

- No inferred due dates or inferred closures: a closure changes only when the owner sends
  `fulfillsDueItemId`, or when they void the vaccine that made it.
- No un-void, and no permanent deletion of a vaccine (FN-02 only).
- No health text in `change_log`: field names only, never the reason, the name or the dates.
- A due date closed by a later vaccine is history: it can't be moved or cleared.

## Approaches

The correction and void flow has one fit: MR-04's pattern (partial update with `version`,
conditional `UPDATE … WHERE version = ?`, `CONFLICT` with the current record, a separate `void`).

For the closure, three readings of "correction … must reopen the prior item" were considered:

- **(a) Chosen by the user, 10 Dec 2026.** `update` takes `fulfillsDueItemId`: a new ID moves the
  closure, `null` reopens it. A date change that would break the closure rule is refused, and the
  owner changes the closure explicitly.
- (b) As (a), but a date change that breaks the rule reopens the due date silently. Rejected: a
  closure would change without the owner choosing it, against VC-04's "always explicit".
- (c) No closure change in `update`; void and enter again. Rejected: too heavy for a wrong pick.

## Design (decided)

**Update:** `vaccines.update({ id, version, vaccineName?, administeredOn?, providerName?,
batchLabel?, nextDueOn?, fulfillsDueItemId?, confirmSimilar?, confirmBeforeBirth? })`.

- A field not sent keeps its value. `null` clears `providerName`, `batchLabel`, `nextDueOn` and
  `fulfillsDueItemId`; `vaccineName` and `administeredOn` can't be cleared. Unknown keys and wrong
  types are `VALIDATION_FAILED`, as in `create`. The pet can't change.
- VC-01's field rules apply to every sent field, all failures in one `VALIDATION_FAILED`. The
  rules compare the merged record (sent values over current ones):
  - `administeredOn` not in the future (owner's today), only when it changes.
  - The next due date not before the administration date: checked when either changes. Keyed
    `nextDueOn` when it was sent, otherwise `administeredOn`.
- **Next due date** (chosen by the user, 10 Dec 2026):
  - none → a date: insert a due row, as `create` does;
  - a date → another date: update `due_on`, bump the row's `version`;
  - a date → `null`: delete the due row (it is the vaccine's own field; `change_log` keeps the
    field name, and reminders key on the due row's ID and date, so reconcile retires them);
  - if a later vaccine closed this due date, changing or clearing it is `VALIDATION_FAILED` on
    `nextDueOn`: "A later vaccine closed this due date. Change that vaccine first."
- **Which due date it closes:**
  - a new ID runs VC-04's checks against the merged administration date (same pet, ACTIVE
    source; not already closed; source given on or before) plus one new one: this vaccine's own
    due date → `VALIDATION_FAILED` on `fulfillsDueItemId`: "A vaccine can't close its own due
    date." (The database CHECK would otherwise throw.) Unknown or another pet's → `NOT_FOUND`.
  - `null` reopens the due date it closes; the same ID it already closes is no change.
  - Moving the closure clears the old link before setting the new one (the unique constraint).
- **Date changes and closures:** a new `administeredOn` must keep every closure valid, otherwise
  `VALIDATION_FAILED` on `administeredOn`:
  - the due date this vaccine closes (and isn't changing in the same call) has a source given
    after the new date → "This vaccine closes the due date of a vaccine given later. Change the
    date or which due date it closes."
  - this vaccine's own due date is closed by a vaccine given before the new date → "A later
    vaccine closed this vaccine's due date. Choose a date on or before it."
- **Warnings**, only when their inputs change, as in MR-04: the same-name-same-day warning
  (`confirmSimilar`) when `vaccineName` or `administeredOn` changes (the record itself excluded),
  and the before-birth warning (`confirmBeforeBirth`) when `administeredOn` changes.
- `administeredOn` is written to `care_records.occurrence_date` in the same write (MR-03
  decision, 7 Dec 2026).
- Nothing changed: return the record as it is (no version bump, no log) when `version` matches,
  otherwise `CONFLICT`.
- Log: `vaccination.updated` on this record with the changed field names (`nextDueOn`,
  `fulfillsDueItemId` included). A reopened due date logs `vaccination.due_reopened` on its source
  record and a newly closed one `vaccination.due_fulfilled` (as `create`), both with fields
  `['nextDue']` and the source's current version.

**Void:** `vaccines.void({ id, version, reason })`.

- The reason uses `normalizeVoidReason` from `@pawcare/core` (MR-04): `VALIDATION_FAILED` on
  `reason`.
- Uses `voidCareRecord` from `care-records/care-record.ts`: `status = 'VOIDED'`, `void_reason`,
  `voided_at`, `version + 1`.
- Reopens the due date this vaccine closed (clears `fulfilled_by_vaccination_id`, bumps the due
  row's `version`), in the same write; logs `vaccination.due_reopened` on its source.
- Its own due date stays as it is: it leaves Care Due, the picker and reminders because its source
  is no longer Active. If a later vaccine closed it, that link stays as history.
- Log: `vaccination.voided` with fields `['status', 'voidReason']`.

**Refusals, in order** (both methods, as MR-04):

1. Malformed shape → `VALIDATION_FAILED`.
2. Malformed, unknown or another owner's ID, or a vaccine whose pet is archived → `NOT_FOUND`.
3. Already voided → `CONFLICT` with the current record.
4. Stale `version` → `CONFLICT` with the current record.
5. Field rules, then the closure rules → `VALIDATION_FAILED`; then the warnings →
   `CONFIRMATION_REQUIRED`.

**List:** `listForPet(petId, { limit, cursor, includeVoided })` keeps its order and cursor rules;
voided records appear only when asked, marked by `status`. A cursor may name a voided vaccine.

## Calls Claude made (check these)

- Voiding can't be undone, a voided vaccine can't be edited, and an archived pet's vaccines can't
  be corrected or voided (all as MR-04).
- Voiding a vaccine whose own due date a later vaccine closed keeps that closure as history.
- A vaccine can't close its own due date (new refusal, keyed `fulfillsDueItemId`).
- The error messages above; exact wording may be polished to match `pets` and `medical`.

## Left to the builder

- Whether the shared due-date checks move into a helper shared by `create` and `update`.
- The input parser file layout (`vaccine-input.ts` gains the update and void parsers).
- Docs: `apps/mobile/AGENTS.md` (the vaccine contract), a `docs/decisions.md` entry, and
  `docs/backlog.csv`: `VC-01-EDIT-APP` added (depends `VC-01-EDIT LOCAL-01`), VC-01-EDIT → In
  Review at the PR.

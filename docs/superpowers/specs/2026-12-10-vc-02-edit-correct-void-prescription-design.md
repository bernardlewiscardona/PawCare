# VC-02-EDIT — Correct or void a prescription

Date: 10 Dec 2026 · Status: approved 10 Dec 2026 · Ticket: VC-02-EDIT · Branch: `VC-02-EDIT-correct-prescription` ·
Spec: `docs/spec/epics/MR.md` (MR-04 note: the same correction and void behaviour for prescription
records; voiding their source cancels pending reminders; historical administrations remain
identifiable), `docs/spec/epics/VC.md` (VC-02 field rules, VC-03 lifecycle and "new dose logs are
blocked for voided prescriptions"), `docs/decisions.md` (5 Dec 2026: VC-02-EDIT exists, corrections
rebuild future doses by changing the prescription, any change to times, dates, schedule mode or
zone bumps `schedule_version`, a mistaken Stop is fixed here; 7 Dec 2026: a record's date change
updates `care_records.occurrence_date` in the same write).

## Intent

An owner who transcribed a prescription wrongly can fix it, or void it with a reason, without
losing what they already logged. When the dates, times or schedule change, the doses and reminders
that are still ahead follow the corrected schedule. A Stop pressed by mistake can be undone, and
the doses that Stop cancelled come back so the owner can log what really happened. A stale edit
never overwrites a newer one.

## Goals

- `prescriptions.update` corrects a prescription of an active pet in any lifecycle (Planned,
  Active, Ended, Stopped), with the version check: medication name, dose instructions, prescriber,
  start date, end date, schedule mode, daily times, and undoing a Stop (`stoppedAt: null`).
- `prescriptions.void` marks it Voided with a 1–500 character reason, with the version check.
- `prescriptions.listForPet` takes `includeVoided` (default false), as `medical` and `vaccines` do.
- Every successful change bumps the record's `version`, sets `updated_at`, and writes its
  `change_log` row in the same write.

## Non-goals

- **Reminder or dose-generator changes.** None are needed for future doses: the reminder runner
  already reconciles after any write to `care_records`, `prescriptions` or `prescription_times`
  (`apps/mobile/src/lib/reminder-runner.ts`), and its step 0 (`generateDoses`) invalidates future
  doses of an older `schedule_version` or of an ineligible prescription (voided, stopped) and
  creates the new ones. A dose whose time has passed gets no reminder (`lateTrigger: null`), so
  doses restored by undoing a Stop never alert.
- **Changing the pet or the time zone.** The pet can't change (void and enter it again, as MR-04).
  The zone keeps following the owner (D-ERD-1); there is no per-prescription zone setting yet.
- **Changing the stop time.** `update` only clears a stop. To stop at another time, undo it and
  stop again (`stop`, VC-03).
- **Screens.** Edit form, Void confirmation, "Show voided" toggle, Undo stop and the conflict
  review are the linked task `VC-02-EDIT-APP`.
- **No migration.** `care_records` already has `version`, `status`, `void_reason`, `voided_at`;
  `prescriptions` has every field; `dose_occurrences.invalidated_at` can be cleared.

## Anti-goals

- No dose is ever invented for the past. Undoing a Stop brings back only dose rows that already
  existed and were cancelled; a corrected schedule creates only future doses (5 Dec 2026 rule).
- A logged dose (Taken or Skipped) is never cancelled, moved or removed by a correction or a void.
- No calculated dosing, no inferred schedule (product guardrail).
- No un-void, and no permanent deletion of a prescription (FN-02 only).
- No health text in `change_log`: field names only, never the reason, the name, the instructions or
  the dates.

## Approaches

The correction and void flow has one fit: MR-04's pattern, as VC-01-EDIT followed it (partial
update with `version`, conditional `UPDATE … WHERE version = ? AND status = 'ACTIVE'`, `CONFLICT`
with the current record, a separate `void`).

The user chose three behaviours (10 Dec 2026):

1. Undoing a Stop **brings back** the doses the Stop cancelled (not: leave them cancelled).
2. A date change that would leave a logged dose outside the course is **refused** (not: allowed,
   leaving the log outside the dates).
3. Past unlogged doses that no longer fit a corrected schedule **stay as they are** (not: cancelled
   in the same save). They were the schedule at the time; the owner may be recording a real change
   from the vet.

For finding the doses to bring back, three ways were considered:

- **(A) Chosen by the user, 10 Dec 2026: work them out from the schedule.** In the same write that
  clears the stop, compute the instants the corrected schedule has between the stop instant and
  now, and re-validate cancelled, unlogged dose rows at those instants. No migration; a combined
  "undo stop and change times" gives the right result; nothing is created. A dose cancelled for
  another reason at an instant that still fits also comes back, which is arguably right.
- (B) Read the Stop's write time from its `prescription.stopped` change-log row and bring back the
  doses cancelled at that moment. Rejected: makes the audit log something the app depends on.
- (C) Add a `cancelled_by` column to doses. Rejected: a migration, and the phone's tables would no
  longer match the server's.

## Design (decided)

**Update:** `prescriptions.update({ id, version, medicationName?, doseInstructions?,
prescriberName?, startsOn?, endsOn?, scheduleMode?, dailyTimes?, stoppedAt?, confirmBeforeBirth?
})`.

- A field not sent keeps its value. `null` clears `prescriberName` and `endsOn`; a blank
  `prescriberName` also clears it (`normalizePrescriberName` returns `null`). `stoppedAt` accepts
  only `null`. `medicationName`, `doseInstructions`, `startsOn`, `scheduleMode` can't be cleared.
  `dailyTimes` replaces the whole set. Unknown keys and wrong types are `VALIDATION_FAILED`, as in
  `create`.
- VC-02's field rules apply to every sent field, all failures in one `VALIDATION_FAILED`, against
  the merged record (sent values over current ones):
  - `medicationName` ≤ 150, `doseInstructions` 1–2,000, `prescriberName` ≤ 150 (core normalizers).
  - `startsOn` a real date (`checkStartDate`; past or future, as `create`).
  - `endsOn` not before `startsOn` (`checkEndDate`), checked when either changes. Keyed `endsOn`
    when it was sent, otherwise `startsOn` with "The start date can't be after the end date."
  - `dailyTimes` with the merged `scheduleMode` (`checkDailyTimes`): 1–24 distinct times for a
    daily schedule, none for As needed or Manual. Switching to As needed or Manual without sending
    `dailyTimes` clears the times; switching to a daily schedule without times is refused on
    `dailyTimes` by `checkDailyTimes`.
- **Logged doses keep the course** (chosen by the user): the local date of every logged dose (its
  `scheduled_at_utc` in the prescription's `time_zone`) must stay within the merged
  `startsOn`–`endsOn`. Otherwise `VALIDATION_FAILED`:
  - on `startsOn`: "A dose was already logged before this date. Choose an earlier start date."
  - on `endsOn`: "A dose was already logged after this date. Choose a later end date."
  - Checked only when that date changes. Removing a daily time or changing the schedule mode never
    affects logged doses.
  - "Logged" means a `dose_logs` row exists for the dose (one per dose, Taken or Skipped, never
    removed). Logs only exist on dose rows, and dose rows only on fixed-daily schedules, so the
    check reads `dose_occurrences.scheduled_at_utc` joined to `dose_logs`, whatever the current
    schedule mode (doses logged while it was fixed daily still count after a switch).
- **A stop stays after the start:** on a stopped prescription that stays stopped, a `startsOn`
  whose 00:00 (in the prescription's zone) is after `stopped_at` → `VALIDATION_FAILED` on
  `startsOn`: "The treatment was stopped before this date. Choose an earlier start date, or undo
  the stop."
- **Before-birth warning** (`confirmBeforeBirth`) when `startsOn` changes, as `create`.
- **Undoing a Stop** (`stoppedAt: null` on a stopped prescription; on one not stopped it is no
  change):
  - clears `prescriptions.stopped_at`;
  - in the same write, **restores** the doses: compute the instants the merged schedule has in
    `[stopped_at, now]` (fixed daily only; within `startsOn`–`endsOn`; each local time resolved
    with `resolveLocalTime` as the generator does). For each instant with no valid dose row,
    re-validate (`invalidated_at = NULL`) the unlogged, invalidated dose row of this prescription at
    that instant, the one with the highest `schedule_version` if there are several. No row is
    inserted. As needed or Manual after the correction → nothing is restored.
  - A stopped prescription keeps its zone while stopped (`followOwnerZone` skips it), so the
    instants match the rows the Stop cancelled even if the owner's zone changed meanwhile. The undo
    then moves a following prescription to the owner's zone in the same write (`timeZone` in the
    log). The window ends at the last stored cancelled dose when that is before now, since doses
    only ever existed about 14 days ahead. (Added after the final review, 11 Dec 2026.)
  - Future doses (after now) are left to the reminder pass, which creates them for the new
    `schedule_version`.
  - "Now" is `deps.now()`, read once per call. The window is closed at both ends: Stop cancelled
    `scheduled_at_utc >= stopped_at`, and the generator only ever reads rows `> now`, so a dose at
    exactly now is restored here and never touched by the generator.
  - Restored rows keep their old `schedule_version`, and that is safe: `generateDoses` only reads
    and changes rows after now, so it never re-invalidates a restored past dose; re-validating an
    existing row inserts nothing, so `UNIQUE (prescription_id, schedule_version,
    scheduled_at_utc)` can't collide; and the one-valid-dose-per-instant index holds because a row
    is restored only where no valid row exists at that instant. The dose list, Care Due and logging
    read `invalidated_at IS NULL` and never the version.
- **Schedule version:** `schedule_version + 1` when `startsOn`, `endsOn`, `scheduleMode`,
  `dailyTimes` or `stoppedAt` changes (5 Dec 2026 rule). Text fields alone don't bump it.
- **Past doses stay** (chosen by the user): a correction never invalidates a dose at or before now.
  Future unlogged doses that no longer fit are invalidated by the reminder pass, as today. Past
  ones stay in the prescription's dose list and can still be logged. Care Due keeps showing them as
  overdue only while the prescription is fixed daily and Active (its query reads fixed-daily
  prescriptions and drops Planned and Ended ones), so a switch to As needed or Manual, a start moved
  into the future or an end moved into the past takes them off Care Due; they stay in the dose list.
  (Corrected after the final review, 11 Dec 2026.)
- `startsOn` is written to `care_records.occurrence_date` in the same write (7 Dec 2026).
- Daily times: delete the removed `prescription_times` rows, insert the new ones, keep the rest.
- Nothing changed: return the record as it is (no version bump, no log) when `version` matches,
  otherwise `CONFLICT`.
- Log: `prescription.updated` on this record with the changed field names (contract names:
  `medicationName`, `doseInstructions`, `prescriberName`, `startsOn`, `endsOn`, `scheduleMode`,
  `dailyTimes`, `stoppedAt`), plus `scheduleVersion` when it was bumped. Restored doses write no
  `change_log` rows (doses never do).

**Void:** `prescriptions.void({ id, version, reason })`.

- The reason uses `normalizeVoidReason` from `@pawcare/core` (MR-04): `VALIDATION_FAILED` on
  `reason`.
- Uses `voidCareRecord` from `care-records/care-record.ts`: `status = 'VOIDED'`, `void_reason`,
  `voided_at`, `version + 1`.
- Allowed in any lifecycle, stopped included. Doses aren't touched in the write: the next reminder
  pass invalidates the future ones and cancels their reminders (the prescription is no longer
  eligible). Past doses stay; logged ones stay readable and new logs are refused (VC-03's existing
  `VOIDED` rule). Care Due drops the prescription's overdue doses (its query needs an ACTIVE record).
- Log: `prescription.voided` with fields `['status', 'voidReason']`.

**Refusals, in order** (both methods, as MR-04 and VC-01-EDIT):

1. Malformed shape → `VALIDATION_FAILED`.
2. Malformed, unknown or another owner's ID, or a prescription whose pet is archived → `NOT_FOUND`
   (`readEditableCareRecord(…, 'PRESCRIPTION')`).
3. Already voided → `CONFLICT` with the current record: "This prescription was voided and can't be
   changed."
4. Stale `version` → `CONFLICT` with the current record (the existing `CONFLICT_MESSAGE`).
5. Field rules, then the logged-dose and stop rules → `VALIDATION_FAILED`; then the before-birth
   warning → `CONFIRMATION_REQUIRED`.

**List:** `listForPet(petId, { limit, cursor, includeVoided })` keeps its order and cursor rules
(`parseVoidableListQuery`); voided records appear only when asked, marked by `status`. A cursor may
name a voided prescription.

## Calls Claude made (check these)

- Every lifecycle can be corrected, Ended and Stopped included; only Voided can't.
- `update` clears a stop but can't move it; to restop at another time, undo and stop again.
- Switching to As needed or Manual clears the daily times without them being sent.
- Undoing a Stop also bumps `schedule_version` (the Stop did), so future doses are made fresh.
- Restoring considers the merged (corrected) schedule, so undoing a Stop and changing the times in
  one save restores only doses at the corrected times.
- The error messages above; exact wording may be polished to match `pets`, `medical` and `vaccines`.

## Left to the builder

- Whether the dose-instant computation for `[stopped_at, now]` is a new export of
  `reminders/dose-generator.ts` (sharing `desiredInstants`) or lives in the prescription module.
- The input parser layout (`prescription-input.ts` gains the update and void parsers; reuse
  `checkIdAndVersion`).
- Docs: `apps/mobile/AGENTS.md` (the prescription contract), a `docs/decisions.md` entry, and
  `docs/backlog.csv`: `VC-02-EDIT-APP` added (depends `VC-02-EDIT LOCAL-01`), VC-02-EDIT → In Review
  at the PR.

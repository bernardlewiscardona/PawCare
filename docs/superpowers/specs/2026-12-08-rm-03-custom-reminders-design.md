                                                                                                                          # RM-03 — Custom reminders

Date: 8 Dec 2026 · Status: approved 8 Dec 2026 · Ticket: RM-03 · Branch: `RM-03-custom-reminders` · Spec:
`docs/spec/epics/RM.md` (RM-03), `docs/design/erd-and-flows.md` (CUSTOM_REMINDERS), RM-02 design
(`2026-12-04-rm-02-source-reminders-design.md`), `docs/decisions.md` (4 Dec PF-04 restore, 5 Dec
zone following and doses)

## Intent

An owner can set a personal reminder for a pet ("Buy food", "Brush teeth"), either once or every
day, outside the medical records. It reaches the inbox and the phone's notifications through the
same reminder pass as vaccines and doses, so the same rules apply: generic notifications, no
duplicates, a 50-alert OS window, and the same time-zone and daylight-saving rules. Changing the
reminder only changes what is still ahead.

## Goals

- Migration 0010: a `custom_reminders` table that mirrors the PostgreSQL baseline.
- `customReminders.create`, `update`, `setEnabled`, `get`, `list`. Every read returns the status
  and the next alert time (the story's "next trigger preview").
- A `customSource` adapter. The reminder pass groups and keys by source (care record or custom
  reminder) instead of `careRecordId` alone.
- `reminders.checkSource` handles custom reminders.
- `owner.update` moves custom reminders to the new zone, as it already does for prescriptions.
- Shared rules in `@pawcare/core`: title, start, end date and the trigger times.

## Non-goals

- Done, snooze, read and dismiss, and the inbox list (RM-04). RM-04 uses `custom_done_at`.
- Screens: the form, list, enable switch and next-alert preview. These are the linked task
  `RM-03-APP`.
- Weekly or monthly recurrence (out of scope for v1).
- A zone chosen for each reminder. Reminders always follow the owner's zone (the user chose this on
  8 Dec 2026).
- Deleting a reminder. Disable stands in for it.

## Anti-goals

- A reminder that marks care done or changes any record.
- The title in a notification, on the lock screen, or in `change_log`. Notifications stay
  `PawCare` / `You have a PawCare reminder`, and the log holds field names only.
- A second alert for the same day of a daily reminder, or for a one-off reminder that has already
  fired.
- Back-filling days missed while a reminder was off or the app was closed.

## Approaches

**Chosen: a second kind of source in the one reminder pass.** The pass already has room for it.
`reminder_schedules.custom_reminder_id` exists, and the one-source CHECK counts it. RM-02 decided
on a single pass, so this adds an adapter and generalizes the keying. The other options were
rejected:

- **A separate pass for custom reminders.** Two passes would compete for the 50 OS slots and
  repeat the cleanup and delivery steps.
- **Storing custom reminders as `care_records`.** That goes against the ERD. A "buy food" reminder
  would appear on the health timeline and be subject to void rules.

## Design

### Storage (migration 0010)

`custom_reminders` follows the baseline: `id`, `owner_id`, `pet_id`, `title`, `starts_at_local`,
`time_zone`, `recurrence`, `ends_on`, `enabled`, `created_at`, `updated_at`, `version`.

- `starts_at_local` is `YYYY-MM-DDTHH:MM:00`, a whole minute with no zone, like PostgreSQL
  `timestamp(0)`. Check it with `strftime('%Y-%m-%dT%H:%M:00', x) IS x`. SQLite's `datetime()`
  writes a space instead of the `T`, so `datetime(x) IS x` would reject every valid value.
  `strftime` returns NULL for an invalid date such as month 13.
- `title` is stored trimmed. The CHECK copies the baseline,
  `length(trim(title)) >= 1 AND length(title) <= 150`, so a stored title also passes on upload.
  `time_zone` must be 1–64 characters.
- `recurrence` is `NONE` or `DAILY`. `enabled` is 0 or 1. `version` is at least 1.
- `ends_on` is null, or `date(ends_on) IS ends_on`, `recurrence = 'DAILY'` and
  `ends_on >= date(starts_at_local)`.
- Same-owner FK `(owner_id, pet_id) → pets (owner_id, id)`. `UNIQUE (owner_id, id)`. An index for
  listing by pet.
- **Phone-only column `repeated_time`**, null or `'EARLIER' | 'LATER'`. It stores the owner's
  choice when the start time occurs twice. The baseline can't store this (it has a `timestamp`
  with no offset), so the column is added to the upload gap list in `erd-review.md`.
- `reminder_schedules.custom_reminder_id` gets no FK. Adding one needs a table rebuild, the same
  reason given for `dose_occurrence_id` in 0008. The pass only writes IDs it has just read for the
  same owner.
- There is no `follows_owner_zone` column. This corrects the brainstorm proposal: the baseline has
  none, and every custom reminder follows the zone, so `time_zone` holds the zone currently in
  effect.

### Create

`customReminders.create({ petId, title, startDate, startTime, repeated?, recurrence, endsOn? })`

- The pet must be an active pet of this owner. Otherwise the result is `NOT_FOUND`, the same as
  for medical events.
- `startDate` + `startTime` are read in the owner's zone.
  - The start must be after now: "Choose a time in the future."
  - A time skipped by a clock change is refused, using the `checkStopTime` wording.
  - A time that occurs twice needs `repeated`.
  - All failures come back together in one `VALIDATION_FAILED`.
- `endsOn` applies only to `DAILY` and must be on or after `startDate`. Sending it with `NONE` is
  a field error.
- The time zone is not an input. It is the owner's zone and is returned on the reminder.
- Saves `enabled = 1` and `version = 1`, and logs `custom_reminder.created`.
- In the same write, it creates the reminder's `reminder_schedules` row (`custom_reminder_id`,
  version 1). That way every custom reminder has a schedule that an archive can flag, even before
  the first pass, or when the start is more than 14 days away.

### Update

`customReminders.update({ id, version, title?, startDate?, startTime?, repeated?, endsOn? })`.
Fields that aren't sent keep their value. `null` clears `endsOn`.

- `recurrence` and the pet can't change. To change them, the owner disables the reminder and
  creates a new one.
- **One-off reminder:** `startDate` / `startTime` can change to a new future time, even after the
  old time has fired. The alert that already fired stays in the inbox, and the new time fires
  once.
- **Daily reminder:**
  - `startTime` can always change. The new time applies from the next alert after now.
  - `startDate` can change only while the start is still ahead.
  - When the start is still ahead, the full start rules apply to the new start. When it has
    passed, only the `HH:MM` format is checked.
- The start rules run only when the start changes. Editing the title of an older reminder never
  fails because its start is in the past (the same pattern as MR-04).
- The end date rule runs whenever `endsOn` or `startDate` is sent. An end date in the past is
  allowed, and the reminder then shows as Ended.
- If nothing changed, the current reminder is returned. A stale `version` returns `CONFLICT`
  (`pets.update` pattern).
- Logs `custom_reminder.updated` with the names of the changed fields.

### Enable and disable

`customReminders.setEnabled({ id, version, enabled })`. Logs `custom_reminder.enabled` or
`custom_reminder.disabled` with fields `['enabled']`.

"On" means the reminder is in effect: `custom_reminders.enabled = 1` **and** its schedule has
`suppressed_by_archive = 0`. A restore leaves `enabled = 1` but keeps the schedule suppressed, so
the stored flag alone would make Enable after a restore do nothing. Asking for the state the
reminder is already in returns it unchanged (no version bump, no log). A stale `version` still
returns `CONFLICT`.

- **Disable:** sets `enabled = 0`, and the next pass cancels the pending alerts. Alerts that
  already fired stay in the inbox.
- **Enable:** sets `enabled = 1`. Alerts are created from now on, with nothing back-filled. An
  enabled one-off reminder whose time has passed stays Past.
- **Enable after a pet restore** is the owner's explicit "recreate" under PF-04 (4 Dec 2026
  decision). In the same write, it:
  - clears `suppressed_by_archive`;
  - bumps the schedule's `schedule_version` (and `version`), as the decision requires;
  - moves the schedule's SUPPRESSED occurrences with `trigger_at_utc > now` to CANCELED. The
    engine treats a SUPPRESSED key as delivered, so a future alert suppressed by the archive would
    otherwise never come back. Passed SUPPRESSED rows stay as they are, and nothing is
    back-filled.

  There is no "never handed to the OS" filter: the pass deletes a handoff once its occurrence
  leaves PENDING, and the notification sync has already removed the OS copy.

### Refusals, in order

These apply to update and setEnabled. They follow MR-04, except there is no voided state.

1. Wrong shape: `VALIDATION_FAILED`.
2. Malformed, unknown or another owner's ID, or a reminder whose pet is archived: `NOT_FOUND`. An
   archived pet's reminders are read-only.
3. Stale `version`: `CONFLICT` with `details.current`.
4. Field rules: `VALIDATION_FAILED`.

### Reads

`get(id)` and `list({ petId?, limit, cursor })` use the standard paging (20 by default, 100 at
most, deterministic order with ID tie-break). Each reminder includes its fields, `timeZone`, the
derived `status` and `nextTriggerAt`.

- `list` without `petId` leaves out archived pets, as Care Due does (VC-04).
- `get`, and `list` with an archived pet's ID, still return that pet's reminders, read-only.
- `status` is derived from the reminder and its schedule (a join to `reminder_schedules`):
  - `PAST`: a one-off whose time has passed.
  - `ENDED`: a daily reminder with no alert left.
  - `DISABLED`: `enabled = 0` (`offReason: 'OWNER'`), or the pet is archived or the schedule has
    `suppressed_by_archive = 1` (`offReason: 'PET_ARCHIVED'`).
  - `ACTIVE`: anything else.
- Precedence is PAST/ENDED, then DISABLED, then ACTIVE.
- `nextTriggerAt` is set only when the status is ACTIVE. It is the first trigger after now that
  the pass would schedule: the same core function the source uses, skipping keys that already have
  an AVAILABLE or SUPPRESSED occurrence (the engine's `done` set). For example, if a daily 08:00
  alert has fired and the owner moves the time to 10:00 at 09:00, both the preview and the pass
  say tomorrow at 10:00.
- `ENDED` and `PAST` use the same rule: no trigger left after now, once done keys are skipped.

### Trigger times (core, shared with the source)

- **One-off:** one alert at the start.
  - A start that occurs twice uses `repeated_time`.
  - After a zone change, the stored choice applies only if the time still occurs twice. If the
    time no longer exists in the new zone, the alert moves to the next valid time.
- **Daily:** one alert on each local date from the start date through `ends_on`.
  - The start date uses the entered choice, as above.
  - Other days follow the recurrence rules: a skipped time moves to the next valid time, and a time
    that occurs twice fires once, at the first instant.
- `ends_on` is a plain date in whatever zone is current, so after a move the last alert is the one
  on that local date ("end date in another zone").
- Moving today's time to one that has already passed (at 07:00, 08:00 → 06:30) means no alert
  today, and the next one is tomorrow at 06:30. This is "from the next alert after now", with no
  late alert.

### Reminder pass

- The source identity becomes `{ kind, id }`. `kind` gains `'CUSTOM'`, which maps to
  `custom_reminder_id`, while care kinds still map to `care_record_id` + `care_record_kind`.
  - Everything that was keyed by `careRecordId` is keyed by source instead: grouping,
    `scheduleSource` find-or-create, wanted keys, expiries and `retireObsolete`.
  - `retireObsolete` covers custom schedules by joining `custom_reminders` → `pets` for the archive
    check: an archived pet suppresses the schedule, anything else cancels.
  - **For custom schedules, `retireObsolete` skips rows whose trigger has passed**
    (`trigger_at_utc <= now`) and leaves them to step 5. Otherwise an alert the OS has already
    shown, for a one-off whose time was then moved or a reminder then disabled, would be canceled
    instead of reaching the inbox. Vaccine and prescription schedules keep today's behaviour;
    widening the rule to them is a separate decision.
  - The pass sets `suppressed_by_archive = 1` on every custom schedule whose pet is archived,
    including schedules with no pending rows. A daily reminder starting more than 14 days out, or
    one whose alerts have all fired, would otherwise come back on its own after a restore.
- `customSource.desired` reads the enabled reminders of active pets.
  - **One-off:** key `custom:{id}:{YYYY-MM-DDTHH:MM}`, `plannedTrigger` = the start,
    `lateTrigger` = null. A new time gives a new key, so a one-off moved after it fired fires
    again. The old pending key is retired as unwanted.
  - **Daily:** one occurrence per local date from today through today + 13 (the same 14 days as
    `DOSE_LOOKAHEAD_DAYS`), limited to `[startDate, endsOn]`.
    - The desired set also includes the past 14 local dates in that range (the same lookback as
      `prescriptionSource`'s `DESIRED_LOOKBACK_MS`). Otherwise yesterday's alert, shown by the OS
      while the app was in the background, would drop out of the wanted keys when the app opens
      the next morning, and be canceled instead of reaching the inbox. A past date with no row is
      never created, because `lateTrigger` is null: nothing is back-filled.
    - Key `custom:{id}:{YYYY-MM-DD}`, `lateTrigger` = null, and `expiresAt` = the next day's
      trigger (no stale alert after the next one is due, as for doses). That trigger is calculated
      even when it falls beyond the 14-day window. On `ends_on` there is no next day, so
      `expiresAt` is null and the 24-hour outage rule applies.
    - Because the key is the date, changing the time of day moves today's pending alert, and
      never adds a second one after today's has fired.
  - The engine already moves a schedule to a new `schedule_version` when timing changes, so custom
    reminders need no version column of their own.
- `checkSource` for a custom occurrence:
  - Returns `{ available: true, kind: 'CUSTOM', petId, customReminderId }` while the reminder is
    on (as in Enable and disable), its pet is active and the key belongs to it: for a daily
    reminder, the key's date lies within `[startDate, endsOn]`, whatever today's 14-day window is.
  - Otherwise returns `{ available: false }`, which covers "disabled reminder with an open
    notification".
- `WATCHED_TABLES` in `src/lib/reminder-runner.ts` gains `custom_reminders`.

### Zone change

`owner.update`, when it changes `timeZone`, moves every custom reminder (archived pets included) to
the new zone in the same write, as `followOwnerZone` does for prescriptions.

- It logs `custom_reminder.zone_followed` with `['timeZone']`, and the reminder's `version` doesn't
  change.
- The wall time stays as entered, and the next pass moves the alerts.
- `previewTimeZoneChange` adds `'custom'` to `moves`.

### Edge cases from the story

- **Pet archived:** pending alerts are suppressed, and the reminders become read-only and are left
  out of the all-pets list. They stay off after the pet is restored, until the owner enables them.
- **Edit during dispatch:** every write is a separate transaction, and the pass runs after it. An
  alert whose trigger has already passed is delivered, never moved or canceled. That's the existing
  rule in `scheduleSource`, plus the custom-schedule rule in `retireObsolete` above. The OS copy of
  an alert canceled while still ahead is removed by the notification sync.
- **Disabled with an open notification:** `checkSource` says unavailable.
- **End date in another zone:** see Trigger times.

## Calls Claude made (check these)

- Every custom reminder follows the owner's zone, there is no `follows_owner_zone` column, and the
  zone is not part of the form. The story lists "time zone" as an input, but the 8 Dec choice and
  the shared rule "owner-local reminders use owner zone" replace that. This goes in
  `decisions.md`.
- `repeated_time` is a phone-only column, because the baseline can't hold an ambiguous start.
- Recurrence and the pet can't change after creation.
- A daily reminder alerts at most once per local date. Moving the time after today's alert has
  fired starts tomorrow.
- A daily reminder's start date can't change once it has begun.
- Enable is the PF-04 "recreate" for reminders suppressed by an archive, and it bumps
  `schedule_version` itself.
- Moving a daily time to one already passed today gives no alert today.
- `retireObsolete` leaves passed rows to step 5 for custom schedules only. Vaccines and
  prescriptions are unchanged.
- Reminders of an archived pet are read-only and left out of the all-pets list.

## Left to the builder

- Exact messages, method and type names, and the `list` sort, which must be deterministic with ID
  as the tie-break.
- Where the trigger calculation lives in core and what it is called.
- Adding `RM-03-APP` to `docs/backlog.csv`, the story's `Status`, the `decisions.md` entry, the
  `erd-review.md` upload-gap note and the `apps/mobile/AGENTS.md` contract lines.

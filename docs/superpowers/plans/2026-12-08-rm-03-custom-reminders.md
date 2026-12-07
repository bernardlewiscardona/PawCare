# RM-03 Custom Reminders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can create, edit, disable and re-enable a one-off or daily reminder for a pet on
the phone data layer. The reminders go through the existing reminder pass, and every read returns
a status and the next alert time.

**Architecture:**
- Pure rules and the trigger calculation live in `@pawcare/core` (`custom-reminder-rules.ts`), so
  the repository's preview and the reminder pass share one function.
- Migration 0010 adds `custom_reminders` and rebuilds `change_log` to accept the new entity type.
- A new `customReminders` repository lives in `apps/mobile/src/data/custom-reminders`.
- The reminder pass (`reminders/reconcile.ts`) is keyed by a source `{ kind, id }` instead of
  `careRecordId`, and gains a `customSource` adapter.

**Tech Stack:** TypeScript, SQLite (`expo-sqlite`; tests on the Node connection), Vitest,
`@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-08-rm-03-custom-reminders-design.md`; story
`docs/spec/epics/RM.md` (RM-03).

## Global Constraints

- **Zone:** every custom reminder uses the owner's current zone (`owners.time_zone`). There is no
  zone input and no `follows_owner_zone` column.
- **Version check:** follow `pets.update` / `medical.update`. Use a conditional
  `UPDATE … WHERE version = ?`, and answer a stale `version` with `CONFLICT` with
  `details.current`.
  - Stale message: `This reminder was changed elsewhere. Review the latest version and try again.`
- **Refusal order** for `update` and `setEnabled`:
  1. Shape → `VALIDATION_FAILED`.
  2. Malformed, unknown or another owner's ID, or a reminder whose pet is archived → `NOT_FOUND`
     (`'Not found'`, `details: null`).
  3. Stale `version` → `CONFLICT`.
  4. Field rules → one `VALIDATION_FAILED` listing every failure.
- **`change_log`** holds field names only, with `entity_type: 'custom_reminder'`. It never holds
  the title or any times. Actions:
  - `custom_reminder.created`, fields `['title','startsAtLocal','recurrence','endsOn']`.
  - `custom_reminder.updated`, with the changed fields from
    `title`, `startsAtLocal`, `repeatedTime`, `endsOn`, in that order.
  - `custom_reminder.enabled` and `custom_reminder.disabled`, fields `['enabled']`.
  - `custom_reminder.zone_followed`, fields `['timeZone']`.
- **Copy** (core rule errors):
  - `Enter a title of 1–150 characters.`
  - `Choose a time in the future.`
  - `This time doesn't exist on that date because the clocks changed. Choose another time.`
  - `This time happens twice on that date. Choose the earlier or the later one.`
  - `The end date can't be before the start date.` (existing `checkEndDate`)
  - `Only a daily reminder can have an end date.`
  - `The start date can't change after a daily reminder has begun.`
- **Occurrence keys:**
  - One-off: `custom:{id}:{YYYY-MM-DD}T{HH:MM}`.
  - Daily: `custom:{id}:{YYYY-MM-DD}`.
- **Windows:** daily alerts look 14 local dates ahead (`DOSE_LOOKAHEAD_DAYS`) and 14 back. They
  never back-fill: a past date has `lateTrigger: null`.
- **Notifications** stay generic. No title in any payload.
- After editing `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests.
- **Commits:** `RM-03: <imperative summary>`, with no Claude trailers.
- **Before calling the work done:** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build
  && pnpm test && pnpm test:e2e`. `test:e2e` needs Postgres; if it can't run locally, say so and
  leave it to CI. `apps/api` is untouched.

## Review Focus

1. **Archived for more than 14 days, then restored and re-enabled.** Every suppressed row is in
   the past, yet Enable must still give a new `schedule_version`, so alerts come back from now on.
   → Task 5, `enable after a restore bumps the schedule version even with no future rows`.
2. **The OS shows a daily alert while the app is in the background, and the app opens the next
   morning.** The alert must reach the inbox (AVAILABLE), not CANCELED. → Task 4,
   `yesterday's shown daily alert reaches the inbox the next morning`.
3. **The owner moves a one-off, or disables a reminder, right after its alert fired but before a
   pass ran.** The fired alert must reach the inbox. → Task 4,
   `a passed pending alert is delivered, not canceled, after a move or disable`.
4. **Preview after today's alert has fired and the time is moved later today.** The preview must
   say tomorrow, matching the pass. → Task 5, `preview skips today after it fired`.
5. **A one-off's start becomes a skipped time after a zone change.** The alert moves to the next
   valid time and isn't dropped or refused. → Task 1,
   `one-off start in a gap after a zone move shifts forward`.

---

### Task 1: Rules and trigger times in core

**Files:**

- Create: `packages/core/src/custom-reminder-rules.ts`,
  `packages/core/src/custom-reminder-rules.spec.ts`
- Modify: `packages/core/src/index.ts` (exports)

**Interfaces:**

- Consumes: `normalizeOptionalText`, `checkDate` (`pet-rules`), `checkDeliveryTime`
  (`reminder-rules`), `resolveLocalTime`, `addDays` (`zone-time`), `localDate`.
- Produces:

```ts
export type Recurrence = 'NONE' | 'DAILY';
export const RECURRENCES: readonly Recurrence[];
export type RepeatedChoice = 'EARLIER' | 'LATER';
export function normalizeReminderTitle(value: string): string | RuleError;
/** Valid date and HH:MM, after `now` in `zone`; gap refused; a repeated time needs `repeated`. */
export function checkReminderStart(
  at: { date: string; time: string; repeated?: RepeatedChoice },
  zone: string,
  now: Date,
): { instant: string; repeatedTime: RepeatedChoice | null } | RuleError;
export interface CustomTiming {
  startsAtLocal: string; // 'YYYY-MM-DDTHH:MM:00'
  repeatedTime: RepeatedChoice | null;
  recurrence: Recurrence;
  endsOn: string | null;
  timeZone: string;
}
export interface CustomTrigger {
  slot: string; // daily 'YYYY-MM-DD'; one-off 'YYYY-MM-DDTHH:MM'
  localDate: string;
  instant: string; // ISO UTC
  expiresAt: string | null; // daily: next date's instant, null on endsOn; one-off: null
}
/** Triggers whose local date lies in [from, to] ∩ [start date, endsOn], ascending. */
export function customTriggers(t: CustomTiming, from: string, to: string): CustomTrigger[];
/** The first trigger with instant > now whose slot is not in `done`; null if none is left. */
export function nextCustomTrigger(
  t: CustomTiming,
  now: Date,
  done: ReadonlySet<string>,
): CustomTrigger | null;
```

- [ ] **Step 1: Write the failing spec** `custom-reminder-rules.spec.ts`. Use `America/New_York`
  for daylight-saving cases: 2026-03-08 02:30 doesn't exist, and 2026-11-01 01:30 happens twice.
  Use `Asia/Manila` otherwise. Cases:
  - `normalizeReminderTitle`: `'  Buy food '` → `'Buy food'`; `''`, `'   '` and 151 characters →
    the title error; exactly 150 passes.
  - `checkReminderStart`:
    - Manila, now `2026-12-08T00:00:00Z`: `{date:'2026-12-09',time:'07:00'}` →
      `{instant:'2026-12-08T23:00:00.000Z', repeatedTime:null}`.
    - The same minute as now, or earlier → `Choose a time in the future.`
    - `'2026-02-30'` → the `checkDate` error; `'24:00'` → the `checkDeliveryTime` error.
    - New York `2026-03-08 02:30` → the clocks-changed error.
    - New York `2026-11-01 01:30` with no `repeated` → the happens-twice error. With `'LATER'` →
      `{instant:'2026-11-01T06:30:00.000Z', repeatedTime:'LATER'}`. With `'EARLIER'` →
      `'2026-11-01T05:30:00.000Z'`.
    - `repeated` sent for an unambiguous time is ignored (`repeatedTime: null`).
  - `customTriggers`:
    - Daily `2026-12-09T07:00:00`, Manila, `endsOn:'2026-12-11'`, from `'2026-12-01'` to
      `'2026-12-31'` → 3 triggers with slots `2026-12-09`, `2026-12-10`, `2026-12-11`.
      `expiresAt` of the first is the second's instant, and the last's is `null`.
    - One-off `2026-12-09T07:00:00` → one trigger, slot `'2026-12-09T07:00'`, `expiresAt: null`.
      An empty list when `'2026-12-09'` is outside `[from, to]`.
    - Daily in New York starting `2026-03-07T02:30:00`: the 2026-03-08 trigger is
      `2026-03-08T07:00:00.000Z` (shifted to 03:00 EDT).
    - Daily starting on `2026-11-01T01:30:00` with `repeatedTime:'LATER'`: the start date uses the
      later instant. A daily starting `2026-10-31T01:30:00` gives one 2026-11-01 trigger, at the
      first instant `2026-11-01T05:30:00.000Z`.
  - `one-off start in a gap after a zone move shifts forward`: one-off `2026-03-08T02:30:00` with
    `timeZone:'America/New_York'` → instant `2026-03-08T07:00:00.000Z`, not an error.
  - `nextCustomTrigger`:
    - Daily `2026-12-09T07:00:00` Manila; now `2026-12-09T00:00:00Z` (08:00 local) → the
      2026-12-10 trigger.
    - Now `2026-12-08T22:00:00Z` (06:00 local on the 9th) with `done = {'2026-12-09'}` → the
      2026-12-10 trigger.
    - One-off already past → `null`. Daily past its `endsOn` → `null`.

- [ ] **Step 2: Run and see it fail.** Run
  `pnpm --filter @pawcare/core exec vitest run src/custom-reminder-rules.spec.ts`. Expected: FAIL,
  because the module doesn't exist yet.

- [ ] **Step 3: Implement** `custom-reminder-rules.ts` and export everything above from
  `index.ts`.
  - `checkReminderStart` follows `checkStopTime`'s structure. Error precedence: date/time format →
    gap → happens twice (with no choice) → not in the future, with the earliest candidate tested
    first. A happens-twice time whose earlier instant is already past is refused as "future", not
    "choose".
  - Resolving a trigger for a date:
    1. `resolveLocalTime(date, HH:MM, zone)`.
    2. On the start date only, when the adjustment is `'repeated'` and `repeatedTime === 'LATER'`,
       use `later`.
    3. Otherwise keep `instant`, which is already shifted for a gap and the first instant for a
       repeat.
  - `nextCustomTrigger` scans dates from `max(startDate, localDate(zone, now))`, at most 3 dates,
    stopping at `endsOn`.

- [ ] **Step 4: Run and see it pass.** Run `pnpm --filter @pawcare/core test` and
  `pnpm --filter @pawcare/core build`. Expected: PASS, and the build succeeds.

- [ ] **Step 5: Commit** `RM-03: Add custom reminder rules and trigger times`.

---

### Task 2: Migration 0010

**Files:**

- Create: `apps/mobile/src/data/migrations/0010-custom-reminders.ts`,
  `apps/mobile/src/data/migrations/schema-0010.test.ts`
- Modify:
  - `apps/mobile/src/data/migrations/index.ts`: register `migration0010`.
  - `apps/mobile/src/data/database.ts`: `TableName` gains `'custom_reminders'`.
  - `apps/mobile/src/data/change-log.ts`: `entityType` gains `'custom_reminder'`.

**Interfaces:**

- Produces: the `custom_reminders` table, with columns `id`, `owner_id`, `pet_id`, `title`,
  `starts_at_local`, `time_zone`, `recurrence`, `ends_on`, `enabled`, `repeated_time`,
  `created_at`, `updated_at` and `version`. Also `change_log` accepting
  `entity_type = 'custom_reminder'`.

- [ ] **Step 1: Write the failing test** `schema-0010.test.ts`, in the style of
  `schema-0009.test.ts`: seed an owner and a pet, then a valid row helper.
  - Accepts:
    - a valid one-off: `starts_at_local '2026-12-09T07:00:00'`, `recurrence 'NONE'`,
      `ends_on NULL`, `repeated_time NULL`;
    - a valid daily with `ends_on '2026-12-09'`, the same day as the start;
    - `repeated_time 'LATER'`.
  - Rejects with a constraint error:
    - `starts_at_local`: `'2026-12-09 07:00:00'`, `'2026-13-01T07:00:00'`, `'2026-12-09T07:00:15'`
      and `'2026-12-09T07:00'`;
    - `title`: `''` and `'   '`, and 151 characters;
    - `recurrence 'WEEKLY'`;
    - `ends_on`: `'2026-12-08'` before the start, `ends_on` on a `'NONE'` reminder, and
      `'2026-02-30'`;
    - `enabled 2`, `version 0`, `repeated_time 'BOTH'`;
    - a `pet_id` of another owner (composite FK).
  - `change_log` accepts an `entity_type 'custom_reminder'` row, keeps the rows it already had, and
    still refuses UPDATE and DELETE.

- [ ] **Step 2: Run and see it fail.** Run
  `pnpm --filter mobile exec vitest run src/data/migrations/schema-0010.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `migration0010`, version 10, name `'custom-reminders'`.
  - Header comment: mirrors CUSTOM_REMINDERS in the baseline; `repeated_time` is phone-only; the
    title is stored trimmed; there is no FK from `reminder_schedules.custom_reminder_id` (table
    rebuild, as for 0008).
  - CHECKs:
    - `strftime('%Y-%m-%dT%H:%M:00', starts_at_local) IS starts_at_local`;
    - `length(trim(title)) >= 1 AND length(title) <= 150`;
    - `length(time_zone) BETWEEN 1 AND 64`;
    - `recurrence IN ('NONE','DAILY')`;
    - `ends_on IS NULL OR (date(ends_on) IS ends_on AND recurrence = 'DAILY' AND ends_on >=
      date(starts_at_local))`;
    - `enabled IN (0,1)`;
    - `repeated_time IS NULL OR repeated_time IN ('EARLIER','LATER')`;
    - `version >= 1`;
    - `created_at` and `updated_at` use the 0009 `strftime('%Y-%m-%dT%H:%M:%fZ', …)` instant
      CHECK.
  - Keys: `UNIQUE (owner_id, id)`, `FOREIGN KEY (owner_id, pet_id) REFERENCES pets (owner_id, id)`,
    and an index on `(owner_id, pet_id)`.
  - Rebuild `change_log` exactly as 0009 does, as `change_log_v5`, with `'custom_reminder'` added
    to the entity-type list.

- [ ] **Step 4: Run and see it pass.** Run
  `pnpm --filter mobile exec vitest run src/data/migrations`. Expected: PASS, including
  `schema.test.ts` with the new `LATEST_VERSION`.

- [ ] **Step 5: Commit** `RM-03: Add the custom reminders table`.

---

### Task 3: Create, get and list

**Files:**

- Create:
  - `apps/mobile/src/data/custom-reminders/custom-reminder-input.ts`: shape parsing.
  - `apps/mobile/src/data/custom-reminders/custom-reminder-repository.ts`
  - `apps/mobile/src/data/custom-reminders/custom-reminder-create.test.ts`
- Modify:
  - `apps/mobile/src/data/types.ts`
  - `apps/mobile/src/data/index.ts`: export the new types.
  - `apps/mobile/src/data/open.ts`: `PawCareData.customReminders`.
  - `apps/mobile/src/data/testing/test-data.ts`: `customReminders`.

**Interfaces:**

- Consumes: Task 1's rules, and `readActivePet` and `readOwnedPetId` (`care-records/care-record.ts`).
  Also `parsePageQuery`, `badCursor`, `UUID` (`paging.ts`), `asRecord`, `rejectUnknown`,
  `INVALID`, `REQUIRED` (`shape.ts`), and `recordChange`.
- Produces in `types.ts`:

```ts
export type CustomReminderStatus = 'ACTIVE' | 'DISABLED' | 'PAST' | 'ENDED';
export interface CustomReminder {
  id: string;
  petId: string;
  title: string;
  startDate: string;
  startTime: string; // HH:MM
  repeatedTime: 'EARLIER' | 'LATER' | null;
  recurrence: 'NONE' | 'DAILY';
  endsOn: string | null;
  timeZone: string;
  enabled: boolean;
  status: CustomReminderStatus;
  offReason: 'OWNER' | 'PET_ARCHIVED' | null; // set only when status is DISABLED
  nextTriggerAt: string | null; // set only when status is ACTIVE
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface CreateCustomReminderInput {
  petId: string;
  title: string;
  startDate: string;
  startTime: string;
  repeated?: 'EARLIER' | 'LATER';
  recurrence: 'NONE' | 'DAILY';
  endsOn?: string | null;
}
export interface CustomReminderPage {
  data: CustomReminder[];
  nextCursor: string | null;
}
```

- Produces in the repository:
  `createCustomReminderRepository(db, deps, ownerId): CustomReminderRepository` with
  `create(input)`, `get(id)` and `list(query?: { petId?: string; limit?: number; cursor?: string })`.
  It also exports `readCustomReminder(c, ownerId, id, now): Promise<CustomReminder | undefined>`,
  which Task 5 uses.

- [ ] **Step 1: Write the failing test** `custom-reminder-create.test.ts`. Use
  `openReadyTestData({ now: new Date('2026-12-08T00:00:00Z') })` (Manila, 08:00 local). Tests:
  - `creates a one-off with its next alert`: `{petId, title:' Buy food ', startDate:'2026-12-09',
    startTime:'07:00', recurrence:'NONE'}` gives:
    - `title 'Buy food'`, `timeZone 'Asia/Manila'`, `enabled true`, `status 'ACTIVE'`;
    - `offReason null`, `nextTriggerAt '2026-12-08T23:00:00.000Z'`, `version 1`.

    `get(id)` returns the same. One `reminder_schedules` row exists with `custom_reminder_id = id`
    and `schedule_version 1`. The last `change_log` row is `custom_reminder.created`, fields
    `["title","startsAtLocal","recurrence","endsOn"]`, and the log doesn't contain `'Buy food'`.
  - `creates a daily with an end date`: `endsOn '2026-12-20'` is kept, and `nextTriggerAt` is the
    first alert.
  - `refuses a past time, a bad title and a misplaced end date together`: `title ''`,
    `startDate '2026-12-08'`, `startTime '07:00'` (already past), `recurrence 'NONE'`,
    `endsOn '2026-12-09'`. The result is `VALIDATION_FAILED` with fields `title`, `startTime`
    (`Choose a time in the future.`) and `endsOn` (`Only a daily reminder can have an end date.`).
    Nothing is written.
  - `refuses an end date before the start`: daily, `endsOn` one day before `startDate`.
  - `asks which of a repeated time`: create the owner via `owner.update` with
    `timeZone 'America/New_York'` and now `2026-10-30T00:00:00Z`.
    `2026-11-01` / `01:30` without `repeated` → `startTime` error. With `'LATER'` → `repeatedTime
    'LATER'`, and `nextTriggerAt '2026-11-01T06:30:00.000Z'`.
  - `rejects bad shapes`:
    - unknown keys → `NOT_ALLOWED`; missing `title`, `startDate`, `startTime` or `recurrence` →
      `REQUIRED`;
    - `recurrence 'WEEKLY'` → `Choose None or Daily.`; `repeated 'BOTH'` → `INVALID`;
    - `endsOn 5` → `INVALID`.
  - `is not found for an archived, unknown or another owner's pet`: each gives `NOT_FOUND`.
  - `lists per pet and for all pets`:
    - order is `starts_at_local ASC, id ASC`, and paging is 20 by default with `nextCursor`;
    - the all-pets list leaves out an archived pet's reminders;
    - `list({petId: archivedPet})` and `get` still return them, as `status 'DISABLED'` with
      `offReason 'PET_ARCHIVED'`;
    - an unknown or another owner's `petId` → `NOT_FOUND`;
    - a bad `limit` or `cursor` → `VALIDATION_FAILED`.
  - `derives PAST and ENDED`: move the clock past a one-off and get `PAST` with `nextTriggerAt
    null`. Move it past a daily's `endsOn` alert and get `ENDED`.

- [ ] **Step 2: Run and see it fail.** Run
  `pnpm --filter mobile exec vitest run src/data/custom-reminders`. Expected: FAIL.

- [ ] **Step 3: Implement the types, input parsing and the repository.**
  - `create` runs in `db.write(['custom_reminders','reminder_schedules','change_log'], …)`. It
    reads the owner's zone, checks the pet with `readActivePet`, and collects every field error
    before throwing.
    - It inserts the reminder, then the schedule row:
      `(id, owner_id, custom_reminder_id, created_at, updated_at)`, with every other column
      defaulted.
  - Status, in precedence order:
    1. The trigger calculation finds no trigger after now (Task 1, with the done set read from
       this schedule's AVAILABLE and SUPPRESSED occurrence keys, stripped of the `custom:{id}:`
       prefix): `PAST` for a one-off, `ENDED` for a daily.
    2. Otherwise `DISABLED`, when `enabled = 0` (`OWNER`), or the pet is archived or the schedule
       has `suppressed_by_archive = 1` (`PET_ARCHIVED`). `OWNER` wins when both are true.
    3. Otherwise `ACTIVE`, with `nextTriggerAt` taken from that trigger.
  - The `Choose None or Daily.` message is a new constant in `shape.ts`.

- [ ] **Step 4: Run and see it pass.** Run
  `pnpm --filter mobile exec vitest run src/data/custom-reminders` and
  `pnpm --filter mobile typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `RM-03: Create and list custom reminders`.

---

### Task 4: Custom reminders in the reminder pass

**Files:**

- Create:
  - `apps/mobile/src/data/reminders/custom-source.ts`
  - `apps/mobile/src/data/reminders/custom-source.test.ts`
- Modify:
  - `apps/mobile/src/data/reminders/source.ts`
  - `apps/mobile/src/data/reminders/reconcile.ts`
  - `apps/mobile/src/data/reminders/reminders-repository.ts`: default adapters
    `[vaccineSource, prescriptionSource, customSource]`, and `checkSource`. The pass only reads
    `custom_reminders`, so its write tables don't change.
  - `apps/mobile/src/data/reminders/vaccine-source.ts` and `prescription-source.ts`: emit
    `source`.
  - `apps/mobile/src/data/types.ts`: the `SourceCheck` custom variant.
  - `apps/mobile/src/lib/reminder-runner.ts`: `WATCHED_TABLES` gains `'custom_reminders'`.
  - The existing reminder tests, but only where they construct a `DesiredOccurrence`.

**Interfaces:**

- Consumes: `customTriggers` (Task 1), and Task 3's schedule row created at create time.
- Produces:

```ts
// source.ts
export type ReminderKind = 'VACCINE' | 'PRESCRIPTION' | 'CUSTOM';
export interface SourceRef { kind: ReminderKind; id: string } // CUSTOM → custom_reminder_id
export interface DesiredOccurrence { source: SourceRef; occurrenceKey: string; plannedTrigger: string;
  lateTrigger: string | null; doseOccurrenceId?: string; expiresAt?: string | null }
// types.ts SourceCheck gains:
| { available: true; kind: 'CUSTOM'; petId: string; customReminderId: string }
```

`careRecordId` and the top-level `kind` on `DesiredOccurrence` are replaced by `source`.

- [ ] **Step 1: Write the failing test** `custom-source.test.ts`. Set it up like
  `reconcile.test.ts`, with an `at(iso)` reminders repository and a `customReminders` repository at
  the same clock. Tests:
  - `a one-off gets one pending alert`: key `custom:{id}:2026-12-09T07:00`, trigger
    `2026-12-08T23:00:00.000Z`, the schedule created in Task 3 reused at version 1.
  - `a daily gets 14 days ahead and expires at the next one`: 14 PENDING rows from today's local
    date (or the start date). Each row's expiry is the next day's trigger, and the last day of an
    `endsOn` has none. Assert this through `deliverDue`: a passed row older than its next trigger
    becomes SUPPRESSED.
  - `yesterday's shown daily alert reaches the inbox the next morning`:
    1. Daily 08:00, reconcile on the 8th at 07:00 local.
    2. `recordHandoffs` for the 8 Dec row.
    3. Reconcile on 9 Dec at 07:30 local.

    The 8 Dec row is AVAILABLE with `available_at` equal to its trigger. No row is created for
    dates before the first pass.
  - `a passed pending alert is delivered, not canceled, after a move or disable`. Two cases: the
    one-off is moved to tomorrow, and the daily is `setEnabled false` via SQL (Task 5 isn't built
    yet: `UPDATE custom_reminders SET enabled = 0`). In both, after the trigger has passed and
    before a pass, the next pass makes the passed row AVAILABLE. Future rows are CANCELED.
  - `an archived pet suppresses the schedule, even with no pending rows`: a daily starting 20 days
    out has no rows. Archive the pet and reconcile: `suppressed_by_archive = 1`. Restore the pet
    (`archived_at = NULL`) and reconcile: still no rows.
  - `disable cancels pending alerts; re-enabling makes a new version`: by SQL toggles. The second
    pass's rows are `schedule_version 2`, and no key that is AVAILABLE is created again.
  - `checkSource for a custom alert`:
    - `{available:true, kind:'CUSTOM', petId, customReminderId}` while the reminder is on;
    - `{available:false}` after `enabled = 0`, after the pet is archived, and for a daily key
      dated after a lowered `ends_on`.
  - `vaccine and prescription reminders are unchanged`: the existing `reconcile.test.ts`,
    `reconcile-expiry.test.ts`, `prescription-source.test.ts` and `vaccine-source.test.ts` pass
    with only the `source` field renamed.

- [ ] **Step 2: Run and see it fail.** Run
  `pnpm --filter mobile exec vitest run src/data/reminders`. Expected: the new file fails.

- [ ] **Step 3: Implement.**
  - `reconcile.ts`: key groups, `sourceKey`, expiries and `wanted` by `` `${kind}:${id}` ``.
    - `scheduleSource` finds the schedule by `custom_reminder_id` for `CUSTOM` and by
      `care_record_id` otherwise. A missing custom schedule is inserted with `custom_reminder_id`
      and no `care_record_kind`.
    - `retireObsolete` takes the kinds:
      - Care kinds keep today's query.
      - For `CUSTOM`, a second query joins `custom_reminders` → `pets` and skips rows with
        `trigger_at_utc <= now`.
    - A new step, before step 3: `UPDATE reminder_schedules SET suppressed_by_archive = 1, version
      = version + 1, updated_at = ?` for custom schedules whose pet is archived and which aren't
      yet suppressed.
    - `deliverDue` reads the expiry by the schedule's source key.
  - `custom-source.ts`:
    - It selects the enabled reminders of active pets, with the owner's zone.
    - For each reminder, it calls `customTriggers(t, addDays(today, -14), addDays(today, 13))`.
    - It emits `source {kind:'CUSTOM', id}`, `occurrenceKey custom:{id}:{slot}`,
      `plannedTrigger = instant`, `lateTrigger: null`, and `expiresAt`.
    - For a one-off, the window still applies: a start more than 13 days out simply has no row
      yet.
  - `checkSource`:
    - Join the schedule on either source.
    - For `CUSTOM`, parse `^custom:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2})?$`.
    - Re-check `enabled = 1`, the pet is active, `suppressed_by_archive = 0`, and that a daily
      key's date lies within `[startDate, endsOn]`.

- [ ] **Step 4: Run and see it pass.** Run
  `pnpm --filter mobile exec vitest run src/data/reminders src/lib` and
  `pnpm --filter mobile typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `RM-03: Schedule custom reminders in the reminder pass`.

---

### Task 5: Update, enable and disable

**Files:**

- Modify: `custom-reminder-input.ts`, `custom-reminder-repository.ts`, `types.ts` and `index.ts`
  (exports).
- Create:
  - `apps/mobile/src/data/custom-reminders/custom-reminder-update.test.ts`
  - `apps/mobile/src/data/custom-reminders/custom-reminder-enable.test.ts`

**Interfaces:**

- Consumes: Task 3's `readCustomReminder`, Task 1's rules, and Task 4's pass (in tests).
- Produces:

```ts
export interface UpdateCustomReminderInput { id: string; version: number; title?: string;
  startDate?: string; startTime?: string; repeated?: 'EARLIER' | 'LATER'; endsOn?: string | null }
export interface SetCustomReminderEnabledInput { id: string; version: number; enabled: boolean }
// repository
update(input: UpdateCustomReminderInput): Promise<CustomReminder>;
setEnabled(input: SetCustomReminderEnabledInput): Promise<CustomReminder>;
```

- [ ] **Step 1: Write the failing tests.**
  - `custom-reminder-update.test.ts`:
    - `moves a one-off to a new future time`: `version 2`, log `custom_reminder.updated`
      `["startsAtLocal"]`. After reconcile, the old pending key is CANCELED and the new one is
      PENDING.
    - `moves a one-off after it fired`: the fired row stays AVAILABLE, and the new key is PENDING.
    - `changes a daily's time from the next alert`: at 07:00 local, 08:00 → 09:00 moves today's
      pending row to 09:00 (new `schedule_version`).
    - `preview skips today after it fired`: at 09:00 local after the 08:00 alert is AVAILABLE,
      changing to 10:00 gives `nextTriggerAt` tomorrow at 10:00, and the pass has no row for today
      at 10:00.
    - `moving a daily's time to one already passed today gives no alert today`.
    - `refuses a new start date once a daily has begun`: the error is `startDate` with the copy
      from Global Constraints.
    - `allows a title edit on an old reminder`: no start rules run, even with `startDate` and
      `startTime` resent unchanged.
    - `checks the end date against the start`; `null` clears `endsOn`; and `endsOn` on a one-off is
      refused.
    - `returns the reminder unchanged when nothing changed`: no version bump and no log. A stale
      version with the same values → `CONFLICT`.
    - `refuses a stale version`: the stale message, with `details.current` at version 2.
    - `is not found for unknown, malformed, another owner's or an archived pet's reminder`.
    - `rejects bad shapes`: `recurrence` and `petId` → `NOT_ALLOWED`, a bad `version` → `VERSION`,
      and a missing `id` → `INVALID`.
    - `writes nothing when refused`.
  - `custom-reminder-enable.test.ts`:
    - `disables and enables`: log actions `custom_reminder.disabled` and `custom_reminder.enabled`
      with `["enabled"]`. Status goes `DISABLED`/`OWNER`, then `ACTIVE`. Pending alerts are
      CANCELED by the next pass and re-created at a new version after enable, with no back-fill
      for dates in between.
    - `same state returns it unchanged`.
    - `enable after a restore bumps the schedule version even with no future rows`:
      1. A daily, archived for 20 days, so every suppressed row is past.
      2. Restore the pet: status `DISABLED`/`PET_ARCHIVED`.
      3. `setEnabled({enabled:true})` with the read version: `version + 1`,
         `suppressed_by_archive = 0`, `schedule_version + 1`, status `ACTIVE`.
      4. The next pass creates alerts from now at the new version. Past SUPPRESSED rows are
         unchanged.
    - `enable after a restore cancels future suppressed alerts so they come back`.
    - `an enabled past one-off stays PAST`.
    - `refuses a stale version`, and a NOT_FOUND for an archived pet.

- [ ] **Step 2: Run and see them fail.** Run
  `pnpm --filter mobile exec vitest run src/data/custom-reminders`. Expected: the new tests fail.

- [ ] **Step 3: Implement** `update` and `setEnabled`.
  - `update` follows `medical.update`'s merge. A field counts as changed only if its normalized
    value differs. The start rules run only when `startDate` or `startTime` changes, as the spec
    describes.
    - Writes `['custom_reminders','change_log']`.
  - `setEnabled` compares the effective "on" state (`enabled = 1 AND suppressed_by_archive = 0`).
    - Turning it on when the schedule is suppressed also, in the same write, clears
      `suppressed_by_archive`, sets `schedule_version + 1` and `version + 1`, and moves that
      schedule's `SUPPRESSED` rows with `trigger_at_utc > now` to `CANCELED`.
    - Writes `['custom_reminders','reminder_schedules','reminder_occurrences','change_log']`.

- [ ] **Step 4: Run and see them pass.** Run
  `pnpm --filter mobile exec vitest run src/data` and `pnpm --filter mobile typecheck`. Expected:
  PASS.

- [ ] **Step 5: Commit** `RM-03: Edit, disable and re-enable custom reminders`.

---

### Task 6: Zone change, contract docs and backlog

**Files:**

- Modify:
  - `apps/mobile/src/data/custom-reminders/custom-reminder-repository.ts`: export
    `followOwnerZoneForCustomReminders`.
  - `apps/mobile/src/data/owner/owner-repository.ts`: call it, and the write tables gain
    `'custom_reminders'`.
  - `apps/mobile/src/data/reminder-preferences/preferences-repository.ts` and `types.ts`: `moves`
    gains `'custom'`.
  - `apps/mobile/AGENTS.md`, `docs/decisions.md`, `docs/design/erd-review.md`, `docs/backlog.csv`
- Test: `apps/mobile/src/data/custom-reminders/custom-reminder-zone.test.ts`, and the existing
  preview test in `reminder-preferences`.

**Interfaces:**

- Produces:
  `followOwnerZoneForCustomReminders(c: SqlConnection, deps: DataDeps, ownerId: string, timeZone:
  string): Promise<void>`. Write tables: `['custom_reminders','change_log']`.

- [ ] **Step 1: Write the failing tests.**
  - `custom-reminder-zone.test.ts`:
    - `moves every reminder to the new zone`: Manila → `Europe/London` via `owner.update`. Every
      reminder, the archived pet's included, has `timeZone 'Europe/London'` and an unchanged
      `version`, with one `custom_reminder.zone_followed` `["timeZone"]` log each.
    - `the wall time stays and the alerts move`: after reconcile, the pending one-off's trigger is
      07:00 London. The old row is CANCELED.
    - `the end date is read in the new zone`: the last daily alert is on `endsOn` in London.
  - The preview test: `moves` equals `['date-only','medication-following-zone','custom']`.

- [ ] **Step 2: Run and see them fail.** Run
  `pnpm --filter mobile exec vitest run src/data/custom-reminders src/data/reminder-preferences`.
  Expected: FAIL.

- [ ] **Step 3: Implement the zone follow and the preview change.**
  - `followOwnerZoneForCustomReminders` mirrors `followOwnerZone` in
    `prescription-repository.ts:422`. It updates `time_zone` only, logs at the reminder's current
    `version`, and leaves `version` and `updated_at` alone.
  - `owner.update` calls it right after `followOwnerZone`.

- [ ] **Step 4: Update the docs.**
  - `apps/mobile/AGENTS.md`: a `customReminders` contract line covering methods, status and
    `offReason`, the time zone not being an input, the refusal order, watch
    `['custom_reminders','reminder_occurrences']`, and the `SourceCheck` CUSTOM variant. Also amend
    the RM-02 engine line: the source is `{ kind, id }`, and custom schedules leave passed rows to
    delivery.
  - `docs/decisions.md`: a 2026-12-08 RM-03 entry, from the design's "Calls Claude made"
    (approved by the user with the design).
  - `docs/design/erd-review.md`: the upload gap `custom_reminders.repeated_time`, which is
    phone-only and has no baseline column.
  - `docs/backlog.csv`: RM-03 becomes `In Review`. Add
    `RM-03-APP,Custom reminder form and list on the phone data layer,Task,RM,Medium,Proposed,RM-03 LOCAL-01,docs/spec/epics/RM.md`.

- [ ] **Step 5: Run everything.** Run `pnpm format:check && pnpm lint && pnpm typecheck && pnpm
  build && pnpm test`. Expected: all pass. Then run `pnpm test:e2e`, and report it as not run if
  Postgres is missing.

- [ ] **Step 6: Commit** `RM-03: Follow the owner's zone and document the contract`.

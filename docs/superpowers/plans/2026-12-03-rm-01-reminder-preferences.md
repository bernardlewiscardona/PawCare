# RM-01 Reminder Preferences Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add reminder preferences, the time-zone change preview, the travel prompt and a notification-permission module to the phone, so RM-02 and VC-02 can build on them.

**Architecture:** Field rules and the daylight-saving rule go in `packages/core`. Migration 0005 adds `reminder_preferences` (one row per owner, uploaded later) and `zone_prompt` (phone-only), and rebuilds `change_log` to accept the new entity type. `src/data/reminder-preferences` holds the repository; `src/lib/notifications.ts` handles the OS permission through an injected adapter, so Vitest never loads native code.

**Tech Stack:** TypeScript, SQLite (`expo-sqlite` in the app, `node:sqlite` in tests), Vitest, `@pawcare/core`, `expo-notifications`, `expo-linking`.

**Spec:** `docs/superpowers/specs/2026-12-03-rm-01-reminder-preferences-design.md` (and `docs/spec/epics/RM.md`, RM-01)

## Global Constraints

- Branch `RM-01-reminder-preferences`; commits `RM-01: <imperative summary>`; no Claude trailers.
- Don't change `apps/api`. `packages/core` changes are additive; run `pnpm --filter @pawcare/core build` after editing core.
- Migrations are append-only: never edit 0001–0004. New date/time CHECKs use `IS`, not `=`.
- Every query filters by `owner_id`; bound parameters only; `change_log` holds field names only.
- Allowed values only: visit lead `60 | 1440` minutes, vaccine lead `1 | 7` days; defaults `1440`, `7`, `'09:00'`.
- Copy fixed by the design: `Choose 24 hours or 1 hour before.`; `Choose 7 days or 1 day before.`; `Enter a time between 00:00 and 23:59.`; Android channel name `Reminders`.
- No notification is scheduled or shown in this story; nothing asks for OS permission except `requestPushPermission`.
- `src/lib/notifications.ts` and its test never import `expo-notifications` or `expo-linking`; only `src/lib/notifications-expo.ts` does. Use relative imports in `src/lib` (Vitest has no `@/` alias).
- Tests: `pnpm --filter mobile exec vitest run <path>`, `pnpm --filter @pawcare/core exec vitest run <path>`.
- Before finishing: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` (`pnpm test:e2e` only if `apps/api/.env` exists).

## Review Focus

1. Before profile setup the owner's zone is the placeholder `'UTC'`: the travel prompt must stay silent until `profileSetupRequired` is false, or every new owner is asked to "move reminders" during onboarding. (Task 6)
2. The phone may name the owner's zone by an alias (`Asia/Calcutta` for `Asia/Kolkata`) or by another zone on the same clock: no prompt when both zones give the same UTC offset every day of the coming year. (Tasks 2, 6)
3. The preview's next delivery when the delivery time has just passed, or is exactly now, in the new zone: it is tomorrow, and the date is the new zone's date, not the phone's. (Task 5)
4. A stale `version` on `update` must not overwrite a newer change, even when the stale request changes a different field. (Task 4)
5. The migration on a phone that already has an owner and change-log rows: its preferences row is created and every old `change_log` row survives the rebuild. (Task 3)

---

### Task 1: Core reminder preference rules

**Files:**
- Create: `packages/core/src/reminder-rules.ts`, `packages/core/src/reminder-rules.spec.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Produces:
  - `APPOINTMENT_LEAD_MINUTES: readonly [1440, 60]`, `VACCINE_LEAD_DAYS: readonly [7, 1]`
  - `DEFAULT_APPOINTMENT_LEAD_MINUTES = 1440`, `DEFAULT_VACCINE_LEAD_DAYS = 7`, `DEFAULT_DATE_ONLY_DELIVERY_TIME = '09:00'`
  - `checkAppointmentLead(value: number): 60 | 1440 | RuleError`
  - `checkVaccineLead(value: number): 1 | 7 | RuleError`
  - `checkDeliveryTime(value: string): string | RuleError` (returns `HH:MM`)

- [ ] **Step 1: Write the failing tests:** `1440` and `60` pass, `120`/`0`/`1440.5` → `Choose 24 hours or 1 hour before.`; `7` and `1` pass, `3` → `Choose 7 days or 1 day before.`; `'00:00'`, `'09:00'`, `'23:59'` pass; `'24:00'`, `'9:00'`, `'09:60'`, `'09:00:00'`, `''`, `' 09:00'` → `Enter a time between 00:00 and 23:59.`
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core exec vitest run src/reminder-rules.spec.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the constants and three functions; export them from `index.ts`.
- [ ] **Step 4: Run** `pnpm --filter @pawcare/core exec vitest run && pnpm --filter @pawcare/core build`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-01: Add the reminder preference rules to core`

### Task 2: Core local-time resolution

**Files:**
- Create: `packages/core/src/zone-time.ts`, `packages/core/src/zone-time.spec.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Produces:
  - `type LocalTimeAdjustment = 'none' | 'shifted' | 'repeated'`
  - `resolveLocalTime(date: string, time: string, zone: string): { instant: string; adjustment: LocalTimeAdjustment }`: `date` is `YYYY-MM-DD`, `time` is `HH:MM`, `instant` is ISO UTC with milliseconds.
  - `observesDst(zone: string, year: number): boolean`
  - `sameClock(a: string, b: string, from: Date): boolean`: true when both zones give the same UTC offset at 12:00 UTC on each of the 366 days starting at `from`.

- [ ] **Step 1: Write the failing tests:**
  - `America/New_York`: `('2026-06-01','09:00')` → `2026-06-01T13:00:00.000Z`, `'none'`; `('2026-03-08','02:30')` → `2026-03-08T07:00:00.000Z`, `'shifted'`; `('2026-11-01','01:30')` → `2026-11-01T05:30:00.000Z`, `'repeated'`.
  - `Australia/Lord_Howe` (30-minute shift): `('2026-10-04','02:15')` → `2026-10-03T15:30:00.000Z`, `'shifted'`; `('2026-04-05','01:45')` → `2026-04-04T14:45:00.000Z`, `'repeated'`.
  - `Asia/Manila` `('2026-12-03','09:00')` → `2026-12-03T01:00:00.000Z`, `'none'`.
  - `observesDst('Europe/Malta', 2026)` true, `observesDst('Asia/Tokyo', 2026)` false, `observesDst('Australia/Sydney', 2026)` true.
  - `sameClock('Asia/Kolkata','Asia/Calcutta', d)` true; `sameClock('Europe/Malta','Europe/Rome', d)` true; `sameClock('Europe/Malta','Europe/London', d)` false; `sameClock('America/New_York','America/Toronto', d)` true; `sameClock('Europe/London','Africa/Abidjan', d)` false (equal in winter only).
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core exec vitest run src/zone-time.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `Intl.DateTimeFormat` parts only (no new dependency). The approach for `resolveLocalTime`:
  - Let `L` be the wall time read as if it were UTC.
  - Let `oA` and `oB` be the zone's offsets at `L − 24h` and `L + 24h`.
  - The candidates are `L − oA` and `L − oB`. Keep the ones whose wall time in the zone equals the input.
  - Two distinct survivors → the earlier one, `'repeated'`. One survivor → `'none'`.
  - No survivor → the transition instant (the first minute in `[L − oB, L − oA]` whose offset is `oB`, found by binary search), `'shifted'`.
- [ ] **Step 4: Run** `pnpm --filter @pawcare/core exec vitest run && pnpm --filter @pawcare/core build`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-01: Resolve local times across daylight-saving changes`

### Task 3: Migration 0005 and the owner's preferences row

**Files:**
- Create: `apps/mobile/src/data/migrations/0005-reminder-preferences.ts`, `apps/mobile/src/data/migrations/schema-0005.test.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts`, `apps/mobile/src/data/migrations/schema.test.ts` (`user_version` 5), `apps/mobile/src/data/database.ts` (`TableName` + `'reminder_preferences' | 'zone_prompt'`), `apps/mobile/src/data/change-log.ts` (`entityType` + `'reminder_preferences'`), `apps/mobile/src/data/owner/owner-repository.ts` (`ensureOwner`), `apps/mobile/src/data/open.ts:173` and `apps/mobile/src/data/testing/test-data.ts` (write tables)

**Interfaces:**
- Produces: `migration0005` (`version: 5`, `name: 'reminder-preferences'`), the tables exactly as in the design's SQL, plus the `change_log` rebuild (copy of 0003's pattern with `entity_type IN ('owner','pet','care_record','reminder_preferences')`, both append-only triggers re-created). `ensureOwner(c, deps)` also inserts the defaults row for a new owner (no extra `change_log` row). Its callers write `['owners', 'reminder_preferences', 'change_log']`.

- [ ] **Step 1: Write the failing tests** in `schema-0005.test.ts` (pattern of `schema-0004.test.ts`):
  - An owner migrated from version 4 gets one row with `push_enabled 0`, `1440`, `7`, `'09:00:00'`, `version 1`.
  - The CHECKs reject `appointment_lead_minutes 120`, `vaccine_lead_days 3`, `push_enabled 2`, times `'24:00:00'`, `'09:00'`, `'09:00:30'` and `'9:00:00'`, and `version 0`.
  - A second row for the same owner fails.
  - `zone_prompt` rejects an empty `declined_zone`.
  - `change_log` rows written before the migration are all still there; `entity_type 'reminder_preferences'` inserts; `'reminder'` fails; UPDATE and DELETE on `change_log` still abort.
  - In `open.test.ts` or `test-data`: a fresh `openTestData()` owner has a preferences row.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/migrations`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, register it, widen `TableName` and `ChangeEntry.entityType`, extend `ensureOwner`, and update both write-table lists.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data`. Expected: PASS (existing tests unchanged except `user_version`).
- [ ] **Step 5: Commit** `RM-01: Add the reminder_preferences and zone_prompt migration`

### Task 4: Read and update preferences

**Files:**
- Create: `apps/mobile/src/data/reminder-preferences/preferences-input.ts`, `apps/mobile/src/data/reminder-preferences/preferences-repository.ts`, `apps/mobile/src/data/reminder-preferences/preferences-repository.test.ts`
- Modify: `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`, `apps/mobile/src/data/open.ts` (`PawCareData.reminderPreferences`), `apps/mobile/src/data/testing/test-data.ts` (return `reminderPreferences`)

**Interfaces:**
- Consumes: Task 1 rules; Task 3 tables.
- Produces (types.ts, exported from `index.ts`): `ReminderPreferences`, `UpdateReminderPreferencesInput`, `TimeZoneChangePreview`, exactly as in the design.
- Produces: `createReminderPreferencesRepository(db: Database, deps: DataDeps, ownerId: string): ReminderPreferencesRepository` with
  ```ts
  get(): Promise<ReminderPreferences>;
  update(input: UpdateReminderPreferencesInput): Promise<ReminderPreferences>;
  previewTimeZoneChange(timeZone: string): Promise<TimeZoneChangePreview>; // Task 5
  zonePrompt(phoneZone: string): Promise<{ phoneZone: string } | null>;    // Task 6
  declineZone(phoneZone: string): Promise<void>;                            // Task 6
  ```
- `parseUpdateReminderPreferencesInput(input: unknown)` follows `owner-input.ts`: allowed keys `version, pushEnabled, appointmentLeadMinutes, vaccineLeadDays, dateOnlyDeliveryTime`; `version` as in owner; a wrong type → `INVALID`.

- [ ] **Step 1: Write the failing tests:**
  - `get()` returns the defaults with `dateOnlyDeliveryTime '09:00'`, `pushEnabled false` and `version 1`.
  - Each allowed value saves. `version` becomes 2, and one `change_log` row is written (entity `'reminder_preferences'`, id = owner id, action `reminder_preferences.updated`, `fields` = the changed names only, no values).
  - `{ version: 1, appointmentLeadMinutes: 120, vaccineLeadDays: 3, dateOnlyDeliveryTime: '25:00' }` → one `VALIDATION_FAILED` naming all three fields, and nothing is written.
  - An unknown key or a `pushEnabled: 'yes'` → `VALIDATION_FAILED`.
  - A stale `version` that changes a different field → `CONFLICT` with `details.current` equal to the saved row, and the saved row is unchanged.
  - Same values with the current version → the row is returned, with no new log row and no version bump.
  - A failure inside the write (an injected throw) leaves no partial update.
  - A second owner's row (via `addOtherOwnerPet`) is never read or changed.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminder-preferences`. Expected: FAIL.
- [ ] **Step 3: Implement** `get` and `update` (pattern of `owner.update`: `UPDATE … WHERE owner_id = ? AND version = ?`; the time is stored as `HH:MM:00` and returned as `HH:MM`). Stub the Task 5 and 6 methods so they throw `new Error('not implemented')`, then wire `reminderPreferences` into `PawCareData`.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data && pnpm --filter mobile exec tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-01: Read and update reminder preferences`

### Task 5: Time-zone change preview

**Files:**
- Create: `apps/mobile/src/data/reminder-preferences/time-zone-preview.test.ts`
- Modify: `apps/mobile/src/data/reminder-preferences/preferences-repository.ts`

**Interfaces:**
- Consumes: `checkTimeZone`, `localDate`, `resolveLocalTime`, `observesDst` from core.
- Produces: `previewTimeZoneChange(timeZone)` → `TimeZoneChangePreview` with `moves: ['date-only', 'medication-following-zone']` and `stays: ['appointments', 'medication-fixed-zone']`. It is read-only. `nextDateOnlyDelivery` is the delivery time resolved on the new zone's today when that instant is strictly after `deps.now()`, otherwise on the new zone's tomorrow.

- [ ] **Step 1: Write the failing tests** (`openReadyTestData`, owner `Asia/Manila`):
  - `'Mars/Base'` → `VALIDATION_FAILED` on `timeZone`.
  - At `2026-12-03T08:00:00Z` (exactly 09:00 in Malta), preview `'Europe/Malta'` with 09:00 → `from 'Asia/Manila'`, `to 'Europe/Malta'`, `nextDateOnlyDelivery` `{ instant: '2026-12-04T08:00:00.000Z', adjustment: 'none' }` (now is not "ahead").
  - At `2026-12-03T07:59:00Z` → `'2026-12-03T08:00:00.000Z'`.
  - `observesDst` true for Malta and false for `'Asia/Tokyo'`.
  - Delivery time `02:30` at `2026-03-28T12:00:00Z`, previewing `'Europe/Malta'` → `{ instant: '2026-03-29T01:00:00.000Z', adjustment: 'shifted' }`.
  - New-zone date rollover: at `2026-12-03T23:30:00Z` previewing `'Pacific/Auckland'` (already 4 Dec there) with 09:00 → `'2026-12-04T20:00:00.000Z'`.
  - The preview writes nothing: no `change_log` rows, and `owner.get().timeZone` is still `'Asia/Manila'`.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminder-preferences/time-zone-preview.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `previewTimeZoneChange`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `RM-01: Preview a time-zone change`

### Task 6: Travel prompt

**Files:**
- Create: `apps/mobile/src/data/reminder-preferences/zone-prompt.test.ts`
- Modify: `apps/mobile/src/data/reminder-preferences/preferences-repository.ts`

**Interfaces:**
- Consumes: `sameClock`, `checkTimeZone` from core; `zone_prompt` table.
- Produces:
  - `zonePrompt(phoneZone)` returns `null` when any of these is true: the profile is not set up yet; `phoneZone` is unknown; `sameClock(owner zone, phoneZone, deps.now())`; `phoneZone` equals the stored `declined_zone`. Otherwise it returns `{ phoneZone }`. When `sameClock` holds, it deletes the `zone_prompt` row (`db.write(['zone_prompt'])`, only if one exists).
  - `declineZone(phoneZone)`: unknown zone → `VALIDATION_FAILED` on `phoneZone`; otherwise it upserts `zone_prompt(owner_id, declined_zone)`. No `change_log` row.

- [ ] **Step 1: Write the failing tests:**
  - Before setup (`openTestData`, zone `'UTC'`), `zonePrompt('Asia/Manila')` → `null`.
  - After setup (`Asia/Manila`): `'Europe/Malta'` → `{ phoneZone: 'Europe/Malta' }`; `'Asia/Manila'` → `null`; `'Not/AZone'` → `null`.
  - `'Asia/Singapore'` (also UTC+8, no DST, so the same clock as Manila) → `null`.
  - After `declineZone('Europe/Malta')`: `'Europe/Malta'` → `null`, and `'America/New_York'` → prompt.
  - Back on `'Asia/Manila'` → `null` and the row is cleared, so `'Europe/Malta'` prompts again.
  - `declineZone` writes no `change_log` row and doesn't change `version`.
  - `declineZone('x')` → `VALIDATION_FAILED`.
  - Only this owner's `zone_prompt` row is read.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminder-preferences/zone-prompt.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `zonePrompt` and `declineZone`.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-01: Ask before moving reminders to the phone's time zone`

### Task 7: Notification permission module

**Files:**
- Create: `apps/mobile/src/lib/notifications.ts`, `apps/mobile/src/lib/notifications.test.ts`, `apps/mobile/src/lib/notifications-expo.ts`
- Modify: `apps/mobile/package.json`, `pnpm-lock.yaml` and `apps/mobile/app.json` (through `pnpm --filter mobile exec expo install expo-notifications`; add `"expo-notifications"` to `plugins`)

**Interfaces:**
- Consumes: `ReminderPreferences` (type only, `../data`).
- Produces (notifications.ts):
  ```ts
  type OsPermission = { status: 'undetermined' | 'granted' | 'denied'; canAskAgain: boolean };
  interface NotificationPermissions { read(): Promise<OsPermission>; request(): Promise<OsPermission>; openSettings(): Promise<void> }
  type PushState = 'on' | 'off' | 'blocked';
  function pushState(prefs: Pick<ReminderPreferences, 'pushEnabled'>, os: OsPermission): PushState;
  function requestPushPermission(p: NotificationPermissions): Promise<{ granted: true } | { granted: false; canOpenSettings: true }>;
  function phoneTimeZone(): string; // Intl.DateTimeFormat().resolvedOptions().timeZone
  ```
- Produces (notifications-expo.ts): `createExpoNotificationPermissions(): NotificationPermissions`. On Android, it creates the `reminders` channel named `Reminders` (default importance) before reading or requesting, maps `expo-notifications` permission responses to `OsPermission`, and `openSettings` calls `Linking.openSettings()`. Check the SDK 58 `expo-notifications` docs for exact names.

- [ ] **Step 1: Write the failing tests** with a fake `NotificationPermissions` that counts calls:
  - `undetermined` → `request` called once, granted → `{ granted: true }`.
  - `undetermined` → denied → `{ granted: false, canOpenSettings: true }`.
  - `denied` with `canAskAgain: true` → prompts once.
  - `denied` with `canAskAgain: false` → no `request` call, denied result.
  - `granted` → no `request` call, `{ granted: true }`.
  - `pushState` for `pushEnabled` false × every status → `'off'`; true × granted → `'on'`; true × denied/undetermined → `'blocked'`.
  - `phoneTimeZone()` passes `checkTimeZone`.
  - The module imports no `expo-*` (a test reads the source file and asserts it doesn't contain `from 'expo-`).
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/lib/notifications.test.ts`. Expected: FAIL.
- [ ] **Step 3: Install and implement:** run `pnpm --filter mobile exec expo install expo-notifications`, add the plugin to `app.json`, then write both files.
- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/lib && pnpm --filter mobile exec tsc --noEmit && pnpm --filter mobile exec expo lint`. Expected: PASS.
- [ ] **Step 5: Commit** `RM-01: Ask for notification permission on the phone`

### Task 8: Decisions, backlog and docs; full check

**Files:**
- Modify: `docs/decisions.md`, `docs/backlog.csv`, `apps/mobile/AGENTS.md`

- [ ] **Step 1: Update `docs/decisions.md`:**
  - "Reminder defaults" → `✅ Confirmed 2026-12-03`.
  - Add the row "Notifications in release 1 | ✅ Confirmed 2026-12-03 | Scheduled on the phone (`expo-notifications`); no device tokens or push provider until AUTH-01 | RM-01–RM-04, IN-04".
  - Add log entries for both, and one for the travel prompt (notice and ask; nothing moves until confirmed).
- [ ] **Step 2: Update `docs/backlog.csv`:**
  - RM-01 → `In Review`.
  - Add `RM-01-APP,Reminder settings screens and zone prompts on the phone data layer,Task,RM,High,Proposed,RM-01 LOCAL-01,docs/spec/epics/RM.md`.
  - Add `RM-01-REGEN,Regenerate owner-local reminders after a time-zone change,Task,RM,High,Proposed,RM-01 RM-02 VC-02,docs/spec/epics/RM.md`.
  - Change VC-01 to `Done` if it still reads In Progress (it is merged).
- [ ] **Step 3: Update `apps/mobile/AGENTS.md`:** add "Data layer" bullets covering:
  - `reminderPreferences.get/update`: watch `['reminder_preferences']`; `pushEnabled` is the owner's choice, not the OS permission.
  - `previewTimeZoneChange`, then `owner.update({ timeZone })` on confirm.
  - `zonePrompt` and `declineZone`: a phone-only preference, like `pet_selection`; call `zonePrompt(phoneTimeZone())` at start and when the app returns to the foreground.
  - `src/lib/notifications.ts`: `requestPushPermission` saves nothing; the screen saves `pushEnabled`.
  - Rebuild the dev build after `expo-notifications`.
- [ ] **Step 4: Run** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` (plus `pnpm test:e2e` if `apps/api/.env` exists). Expected: all pass.
- [ ] **Step 5: Commit** `RM-01: Record the reminder decisions and update the backlog`

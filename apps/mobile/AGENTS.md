This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

Use `bunx` instead of `npx` if the project uses bun (`bun.lock` present).

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md

## Data layer (LOCAL-01)

PawCare's data lives on the phone, in an SQLCipher-encrypted SQLite database behind `src/data`. Screens import only from `@/data` (`src/data/index.ts`). Shared rules and error codes come from `@pawcare/core`; after editing core, run `pnpm --filter @pawcare/core build`.

- Repositories (`owner/`, `pets/`) go through `Database.write(tables, fn)` with the tables declared, and reads through `Database.read`. Everything runs on one serialised queue, so never call `read` or `write` inside another's callback.
- Every mutation calls `recordChange` (`change-log.ts`) in the same transaction, with field names only, never values or health text.
- Repositories are created with the phone's owner ID (from `ensureOwner`), and every query filters by `owner_id`, even though a phone holds one owner today.
- The selected pet (PF-03) is `pets.selected()` / `pets.select(id)`; watch `['pets', 'pet_selection']` with `useLiveQuery`. It is a device preference: no `version`, no `change_log` row, not uploaded. When the selected pet is archived or missing, `selected()` falls back to the oldest active pet, or `null`. Creating a pet selects it. Care forms still take an explicit `petId`, never "whatever is selected".
- `pets.update({ id, version, ...fields })` edits an active pet; `null` clears an optional field. A changed weight sent without `weightMeasuredOn` is dated today in the owner's zone; re-sending the stored weight keeps its date. A stale `version` gives `CONFLICT` with `details.current`.
- Health records (MR-01 onwards) are a `care_records` parent plus exactly one subtype row (`medical_events`, later vaccines, prescriptions and appointments), written in the same `db.write`. SQLite can't check this at commit as PostgreSQL's deferred trigger does, so the repository and its tests do, and AUTH-01's upload must re-check it. Records are always `provenance: 'OWNER_ENTERED'`; screens label them Owner-entered.
- `medical.create`, `medical.get` and `medical.listForPet(petId, { limit, cursor })` (active records, newest date first); watch `['care_records', 'medical_events']` with `useLiveQuery`. Creating needs an active pet; reading still works for an archived one.
- `CONFIRMATION_REQUIRED` is a warning the owner can override: show `details.warnings` per field, and on "Save anyway" resend the same input with the named `confirm…` flag (first use: `confirmBeforeBirth`). Field errors always come before warnings.
- `vaccines.create`, `vaccines.get` and `vaccines.listForPet` (VC-01); watch `['care_records', 'vaccinations', 'vaccine_due_items']`. `nextDue` is `null` when no date was entered: show "No next date recorded" and never infer one. `nextDue.overdue` is worked out when read (due date before the owner's today), so re-read when the screen regains focus. A create can return both warnings at once (`confirmSimilar`, `confirmBeforeBirth`); resend with every flag the owner confirmed.
- `prescriptions.create`, `prescriptions.get` and `prescriptions.listForPet` (VC-02); watch `['care_records', 'prescriptions', 'prescription_times']`. `dailyTimes` are `HH:MM` in the prescription's `timeZone` and empty unless `scheduleMode` is `FIXED_DAILY`; show As needed and Manual as recorded, never as daily doses. `lifecycle` (Planned / Active / Ended) is worked out when read, so re-read when the screen regains focus. A start before the pet's birth returns `CONFIRMATION_REQUIRED` (`confirmBeforeBirth`). A zone change through `owner.update` moves following prescriptions. `prescriptions.hasDailySchedule()` says whether to offer the exact-alarm prompt (`src/lib/exact-alarms.ts`, `exactAlarmState`). There is no edit or void until `VC-02-EDIT`; when it lands, a change to times, dates, mode or zone must bump `schedule_version`.
- `prescriptions.stop({ id, version, at? })` and `doses` (VC-03). Omit `at` to stop now; `at` errors are on field `at`. "Only a current treatment can be stopped." is keyed `id`: show it as a form-level message. `doses.listForPrescription`, `doses.get`, `doses.log` and `doses.correct` work on scheduled dose records only; `actionable` says whether to offer Log or Correct. Errors are keyed `doseId`: "You can log this dose on its day.", "This treatment was voided.", "This dose is after the treatment was stopped." CONFLICT returns the current dose. Watch `['dose_occurrences', 'dose_logs', 'prescriptions', 'care_records', 'pets']`. `actionable` and the "end of today" bound are worked out when read, so re-read when the screen regains focus.
- `careDue.list({ petId?, limit?, cursor? })` (VC-04) and `vaccines.create` with `fulfillsDueItemId`, `vaccines.listOpenDueItems(petId)`. Rows are `VACCINE_DUE` (group OVERDUE, TODAY or UPCOMING within 30 days), `DOSE` (a dose later today, group TODAY; `id` is for `doses.log`) and `OVERDUE_DOSES` (one row per prescription, with `count` and `oldestScheduledAt`; open the VC-03 checklist for it). Overdue comes first, then today, then upcoming; paging is the usual default 20 / max 100 with `nextCursor`. An unknown or another owner's `petId` is `NOT_FOUND`; an archived pet's own `petId` gives an empty page; a `cursor` no longer listed is `VALIDATION_FAILED` on `cursor`: the list changed, so re-read from the first page (use `limit: 100`; the list is small). "Today" is the owner's zone for vaccine rows and the prescription's own `timeZone` for dose rows (`DOSE`, `OVERDUE_DOSES`). Doses of Stopped or Ended prescriptions are not listed. Closing a due date: pass `fulfillsDueItemId` from `listOpenDueItems` when recording a vaccine; errors are on `fulfillsDueItemId`: "This due date is already closed. Choose another one." and "Choose a due date from a vaccine given on or before this one."; an unknown or other pet's due date is `NOT_FOUND`. A correction or void of that vaccine doesn't reopen it until `VC-01-EDIT`. Watch `['vaccine_due_items', 'vaccinations', 'dose_occurrences', 'dose_logs', 'prescriptions', 'care_records', 'pets', 'owners']`; the list is worked out from the clock when read, so re-read when the screen regains focus.
- Steps shared by every care-record kind (owner's active pet, owner's today, the `care_records` insert, the before-birth text) live in `src/data/care-records/`; new record kinds use them.
- `reminderPreferences.get()` / `update({ version, ...fields })` (RM-01); watch `['reminder_preferences']`. Visit lead is 60 or 1440 minutes, vaccine lead 1 or 7 days, `dateOnlyDeliveryTime` is `HH:MM` in the owner's zone. `pushEnabled` is the owner's choice for this phone, not the OS permission: show `pushState(prefs, os)` from `src/lib/notifications.ts`: `needs-permission` means the phone can still ask (call `requestPushPermission`), `blocked` means only the phone's settings can allow it (offer `openSettings`). A stale `version` gives `CONFLICT` with `details.current`.
- `src/lib/notifications.ts`: `requestPushPermission(createExpoNotificationPermissions())` shows the OS prompt when it still can and saves nothing; the settings screen saves `pushEnabled` with its other fields on Save, the onboarding screen right after the answer. Re-read the permission when the screen regains focus. `expo-notifications` is a native module: rebuild the dev build and test APK.
- Time-zone change: show `reminderPreferences.previewTimeZoneChange(zone)` (what moves, what stays, the next date-only reminder and the daylight-saving rules), then confirm with `owner.update({ timeZone, version })`. Travel: call `reminderPreferences.zonePrompt(phoneTimeZone())` at start and when the app returns to the foreground; on "keep my zone" call `declineZone(zone)`. The declined zone is a phone preference like `pet_selection` (watch `['zone_prompt', 'owners']`). "Keep my zone" covers every zone on the same clock as the declined one.
- `reminders.reconcile()`, `reminders.upcoming(limit)` and `reminders.checkSource(occurrenceId)` (RM-02); watch `['reminder_occurrences']`. `isDelayed(triggerAt, availableAt)` (exported from `src/data`) is true when an item reached the inbox more than 15 minutes after its trigger: show the "delayed" label from it. Engine rules: a delivered key (AVAILABLE or SUPPRESSED, any version) is never re-created; a timing change moves the whole schedule to one new `schedule_version`; schedules with `suppressed_by_archive = 1` or `enabled = 0` get no new occurrences (PF-04's "recreate" needs a new `schedule_version`).
- A new reminder source adds a `SourceAdapter` (`src/data/reminders/source.ts`: `desired(c, ctx)` returns `DesiredOccurrence[]` with `plannedTrigger` / `lateTrigger`) and its tables to `WATCHED_TABLES` in `src/lib/reminder-runner.ts`. The runner (`src/components/reminder-runner.tsx`) is mounted once inside `DataGate` in `src/app/_layout.tsx`; don't mount it elsewhere. Migration 0006 has no FKs to `custom_reminders`, `inventory_alerts` or `dose_occurrences`; their stories add them (doses exist since 0008, but the FK needs a table rebuild).
- Doses (RM-02-RX): `reconcile` first runs `generateDoses` (`src/data/reminders/dose-generator.ts`), which keeps each fixed-daily prescription's doses 14 days ahead in `dose_occurrences`, future only: past doses are never created, changed or invalidated. `prescriptionSource` reminds once per dose (`dose:{doseId}`, `expiresAt` = the next dose), and `checkSource` returns `kind: 'PRESCRIPTION'` with `doseOccurrenceId`. The runner reads Android's exact-alarm permission and re-schedules every notification on its first sync after start and whenever the permission changes (revoking it cancels the alarms and restarts the app).
- Notification content is generic (no pet or health text): `src/lib/notification-sync.ts` schedules the 50 nearest future PENDING occurrences with the OS when push is on, and records handoffs; it leaves due or delivered notifications for the OS to fire and never cancels them while push is on. Before acting on a tapped notification, call `reminders.checkSource(occurrenceId)`: it re-checks the live source and ignores `schedule_version`, so delivered items from an older version stay openable.
- Still to verify on a real Android device (RM-01): Hermes' `Intl` gives 24-hour `formatToParts` output (core's `wallTimeFromParts` throws on 12-hour output rather than returning a wrong instant), and `phoneTimeZone()` changes after the phone's time zone changes and the app returns to the foreground. If it doesn't, switch `phoneTimeZone` to `expo-localization` (`getCalendars()[0].timeZone`).
- New migrations check dates with `CHECK (date(x) IS x)`: `date()` returns NULL for e.g. `2026-13-01`, and a `CHECK` that is NULL passes, so `= x` lets it through (0001 and 0003 still use `=`; tightening them is LOCAL-03).
- Migrations in `src/data/migrations/` are append-only, numbered, and tracked by `PRAGMA user_version`. Never edit a released migration; add a new one.
- SQL uses bound parameters only. Never build SQL by string concatenation with user input.
- Tests use `openTestData()` from `src/data/testing` (over `node:sqlite`), not a mocked database.
- Errors are `DataError` carrying the same codes as the API (`errors.ts`), with field-level details for validation.
- `openPawCareData` reports `ready`, `encryption-unavailable`, `too-new`, `key-missing` or `failed`; `DataGate` shows the matching screen. "Start fresh" retires the database files and copies the key, and never deletes.
- Encryption needs a development or release build. In Expo Go the database is unencrypted and the banner "Development data, not encrypted" shows (development only). Device verification on Android is still pending.

# RM-01 — Reminder preferences and notification permission (phone data layer)

Date: 3 Dec 2026 · Status: approved 3 Dec 2026 · Ticket: RM-01 · Branch: `RM-01-reminder-preferences`
· Spec: `docs/spec/epics/RM.md` (RM-01), `docs/spec/00-overview.md` (shared requirements)

## Intent

Owners choose when PawCare reminds them (visit lead time, vaccine lead time, the time of day for
date-only reminders) and whether this phone may show notifications. RM-01 is first in line on the
remaining phase-1 path (RM-01 → RM-02 → VC-02 → MR-03 → MR-04): VC-02 depends on it, and RM-02
reads these preferences to schedule reminders.

Release 1 is local-first (decision 24 Nov 2026), so "push" means **notifications the phone
schedules itself** (decided 3 Dec 2026). There is no push token, no push provider and no server.
"Push on" means "alert me on this phone". In-app reminders (the inbox, RM-02/RM-04) always work,
whatever the notification setting.

We deliver the on-phone data layer, its contract and a small notification-permission module. The
screens already exist against the demo store (`src/app/settings/notifications.tsx`,
`src/app/turn-on-reminders.tsx`); moving them onto this contract, and building the time-zone
change preview screen, is `RM-01-APP`.

## Goals

- Migration 0005: a `reminder_preferences` table mirroring the ERD, one row per owner.
- `reminderPreferences.get()` and `reminderPreferences.update(...)`, owner-scoped, with `version`
  conflicts and a `change_log` row.
- `reminderPreferences.previewTimeZoneChange(zone)`: what moves and what stays when the owner's
  zone changes, with the daylight-saving rules.
- A shared rule in `@pawcare/core` that turns a local date and time in a zone into one instant,
  applying the daylight-saving rules (gap → next valid time; repeated hour → first instant).
- `src/lib/notifications.ts`: reads and requests the OS notification permission, opens the
  phone's settings, and works out the state the screens show.
- Travel: notice when the phone's time zone no longer matches the owner's, so the app can offer
  the time-zone change preview. Nothing changes until the owner confirms.
- `expo-notifications` installed (RM-02 needs it to schedule notifications).

## Non-goals

- Scheduling or showing any notification, the inbox, occurrences (RM-02, RM-04).
- Regenerating occurrences after a zone change: none exist yet. Tracked as `RM-01-REGEN`
  (depends on RM-01, RM-02, VC-02), so RM-01 can be Done without it.
- Device tokens, push providers, "expired token" and "multiple devices" edge cases: no server in
  release 1. They return with AUTH-01.
- Android's exact-alarm permission (`SCHEDULE_EXACT_ALARM` / `USE_EXACT_ALARM`). Without it,
  Android 12+ may deliver set-time notifications late. It belongs with scheduling in RM-02, which
  adds it as a separate check next to `pushState`, so RM-01's contract stays as it is. *(Our
  call.)*
- Quiet hours, SMS, email (deferred by the spec). Medication times (VC-02).
- Changing how the owner's zone is saved: it stays `owners.time_zone`, edited with
  `owner.update` (PF-01).

## Anti-goals

- Any reminder setting that marks care done or changes a record.
- Health details in notification channel names or any lock-screen text.
- Asking for OS permission without the owner tapping "turn on" (no prompt at app start).
- Reminder options beyond the spec's fixed choices (no custom lead times).

## Approaches (decided 3 Dec 2026 by the user)

| Question | Chosen | Rejected |
| --- | --- | --- |
| What "push" means with no server | Notifications scheduled on the phone; no token table | Registering a push token now for a later server (unused in release 1) |
| RM-01 scope | Data layer **plus** a notification-permission module, so all three acceptance criteria have tests | Data layer only, leaving the OS prompt and settings link to `RM-01-APP` (criterion 1 untested in our layer) |
| Where preferences live | Separate `reminder_preferences` table, as in the ERD | Columns on `owners` (breaks "upload as a copy") |
| Travel ("zone changes during travel") | Notice and ask: when the phone's zone differs from the owner's, the app offers the zone-change preview; nothing moves until the owner confirms | Following the phone's zone automatically (reminders shift silently on every trip); ignoring it until the owner edits the profile |
| Reminder defaults | The spec's defaults: 24 hours before visits, 7 days before vaccines, 09:00 for date-only reminders. Recorded as confirmed in `docs/decisions.md` (user did not object, 3 Dec 2026) | — |

## Design

### `packages/core`

- `APPOINTMENT_LEAD_MINUTES = [1440, 60]`, `VACCINE_LEAD_DAYS = [7, 1]`, defaults `1440`, `7`,
  `'09:00'`.
- `checkAppointmentLead(n)`, `checkVaccineLead(n)`: one of the allowed values, else
  `Choose 24 hours or 1 hour before.` / `Choose 7 days or 1 day before.`
- `checkDeliveryTime(value)`: `HH:MM`, 00:00–23:59, two digits each, else
  `Enter a time between 00:00 and 23:59.`
- `resolveLocalTime(date, time, zone)` → `{ instant: string (ISO UTC), adjustment: 'none' |
  'shifted' | 'repeated' }`. A time that doesn't exist that day (spring forward) moves to the
  next valid local time and reports `'shifted'`; a time that happens twice (fall back) resolves
  to the first instant and reports `'repeated'`. Uses `Intl` only (no new dependency), like
  `localDate`. RM-02 and `RM-01-REGEN` reuse it.
- `observesDst(zone, year)`: true when the zone's UTC offset differs between 1 January and
  1 July of that year.

### Migration `0005-reminder-preferences`

```sql
CREATE TABLE reminder_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES owners (id),
  push_enabled INTEGER NOT NULL DEFAULT 0 CHECK (push_enabled IN (0, 1)),
  appointment_lead_minutes INTEGER NOT NULL DEFAULT 1440
    CHECK (appointment_lead_minutes IN (60, 1440)),
  vaccine_lead_days INTEGER NOT NULL DEFAULT 7 CHECK (vaccine_lead_days IN (1, 7)),
  date_only_delivery_time TEXT NOT NULL DEFAULT '09:00:00'
    CHECK (time(date_only_delivery_time) IS date_only_delivery_time
      AND substr(date_only_delivery_time, 7, 2) = '00'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
INSERT INTO reminder_preferences (owner_id, created_at, updated_at)
  SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM owners;
```

- The time is stored as `HH:MM:SS` so it uploads unchanged into PostgreSQL `time(0)`; the
  contract shows `HH:MM`. *(Our call.)*
- Every owner has exactly one row: the migration creates it for an existing owner, and
  `ensureOwner` creates it alongside a new owner (in the same transaction, without its own
  `change_log` row, as `owner.created` already covers the owner). *(Our call.)*
- `change_log.entity_type` gains `'reminder_preferences'`. The column has a `CHECK` list, so the
  table is rebuilt the way 0003 rebuilt it (copy rows, keep the append-only triggers). *(Our
  call: logging under `'owner'` would mix two version counters on one entity.)*
- `TableName` gains `'reminder_preferences'` and `'zone_prompt'`.

The same migration adds the device preference for the travel prompt. Like `pet_selection`, it
belongs to the phone, not the owner's data: no `version`, no `change_log` row, not uploaded.
*(Our call.)*

```sql
CREATE TABLE zone_prompt (
  owner_id TEXT PRIMARY KEY REFERENCES owners (id),
  declined_zone TEXT NOT NULL CHECK (length(declined_zone) BETWEEN 1 AND 64)
);
```

### Contract (`src/data/index.ts`)

```ts
interface ReminderPreferences {
  pushEnabled: boolean;             // the owner's choice for this phone, not the OS permission
  appointmentLeadMinutes: 60 | 1440;
  vaccineLeadDays: 1 | 7;
  dateOnlyDeliveryTime: string;     // 'HH:MM', in the owner's time zone
  version: number;
  updatedAt: string;
}
interface UpdateReminderPreferencesInput {
  version: number;
  pushEnabled?: boolean;
  appointmentLeadMinutes?: number;
  vaccineLeadDays?: number;
  dateOnlyDeliveryTime?: string;
}
interface TimeZoneChangePreview {
  from: string;                     // current owners.time_zone
  to: string;
  dateOnlyDeliveryTime: string;     // 'HH:MM', stays the same local time in the new zone
  nextDateOnlyDelivery: { instant: string; adjustment: 'none' | 'shifted' | 'repeated' };
  observesDst: boolean;             // the new zone has clock changes this year
  moves: ('date-only' | 'medication-following-zone')[];   // always both
  stays: ('appointments' | 'medication-fixed-zone')[];    // always both
}
```

- `reminderPreferences.get()`: this owner's row.
- `reminderPreferences.update(input)`: shape check → field rules (one `VALIDATION_FAILED` with
  every failing field) → one `db.write(['reminder_preferences', 'change_log'])`: update with
  `WHERE owner_id = ? AND version = ?`; a stale version gives `CONFLICT` with `details.current`;
  no actual change with the current version returns the row unchanged (same as `owner.update`).
  `change_log`: entity `'reminder_preferences'`, entity ID = owner ID, action
  `reminder_preferences.updated`, changed field names only.
- `reminderPreferences.previewTimeZoneChange(zone)`: `checkTimeZone` (field error on `timeZone`),
  reads the owner's current zone and delivery time, and computes `nextDateOnlyDelivery` with
  `resolveLocalTime` for the next day on which the delivery time is still ahead, in the new zone.
  Read-only. The app shows it, and on confirm calls `owner.update({ timeZone, version })`. Once
  `RM-01-REGEN` lands, that update also regenerates occurrences in the same transaction.
- The preview's `moves`/`stays` are fixed lists today; they make the screen state what the spec
  says (date-only and zone-following medication reminders move; recorded appointment instants
  never move). *(Our call: no counts until occurrences exist.)*
- `reminderPreferences.zonePrompt(phoneZone)` → `{ phoneZone } | null`: returns the phone's zone
  when it differs from `owners.time_zone`, is a known zone, and isn't the zone the owner last
  declined. Otherwise `null`. When the phone's zone equals the owner's again, the stored declined
  zone is cleared, so the next trip asks again.
- `reminderPreferences.declineZone(phoneZone)`: remembers "keep my zone" for that phone zone, so
  the app doesn't ask on every launch during one trip. Accepting goes through the preview and
  `owner.update` as above; a later prompt for a different zone still appears.
- `PawCareData` gains `reminderPreferences`; watch `['reminder_preferences', 'zone_prompt',
  'owners']` with `useLiveQuery`.

### Notification permission (`src/lib/notifications.ts`)

```ts
type OsPermission = { status: 'undetermined' | 'granted' | 'denied'; canAskAgain: boolean };
interface NotificationPermissions {
  read(): Promise<OsPermission>;
  request(): Promise<OsPermission>;
  openSettings(): Promise<void>;
}
type PushState = 'on' | 'off' | 'blocked';   // blocked = owner chose on, the phone says no

function pushState(prefs: ReminderPreferences, os: OsPermission): PushState;
function requestPushPermission(
  permissions: NotificationPermissions,
): Promise<{ granted: true } | { granted: false; canOpenSettings: true }>;
function phoneTimeZone(): string;
```

- `requestPushPermission` settles the OS permission only and **saves nothing**. If the status is
  `undetermined`, or `denied` with `canAskAgain`, it calls `request()` (this shows the OS
  prompt). If already granted, it doesn't prompt. Denied → `canOpenSettings`, so the screen
  offers the settings link; in-app reminders keep working.
- The screen saves `pushEnabled` through `reminderPreferences.update`: the settings screen
  together with its other fields on Save (one version, and the discard guard still undoes an
  unsaved toggle); the onboarding screen right after the permission answer. Saving inside the
  permission step would raise `version` under the settings form and make its Save conflict.
  *(Our call.)* Turning push off is a plain `update` and leaves the OS permission as it is.
- `phoneTimeZone()`: the phone's IANA zone, for `zonePrompt`. Use
  `Intl.DateTimeFormat().resolvedOptions().timeZone` if Hermes reports the device zone on
  Android; otherwise `expo-localization` (`getCalendars()[0].timeZone`). Check the SDK 58 docs.
  The app calls `zonePrompt` at start and when it returns to the foreground.
- `pushState` gives `'blocked'` when the owner chose on but the OS permission was revoked outside
  the app. The screen re-reads `read()` when it regains focus and shows the settings link.
- The Expo adapter (`createExpoNotificationPermissions`) lives in its own file, so Vitest never
  loads the native module. It wraps `expo-notifications` (read/request permission) and
  `expo-linking` (`Linking.openSettings()`). On Android it first creates one notification channel
  with a generic name ("Reminders"); Android 13+ needs a channel before it shows the prompt.
  Check the SDK 58 `expo-notifications` docs for the exact calls.
- `expo-notifications` is added with `pnpm --filter mobile exec expo install expo-notifications`
  and its config plugin in `app.json`. It's a native module, so the dev build and test APK need
  rebuilding (README).

### Decisions and backlog

- `docs/decisions.md`: "Reminder defaults" → ✅ Confirmed 3 Dec 2026 (24h, 7 days, 09:00);
  a new row and log entry for "Notifications are scheduled on the phone in release 1" (no device
  tokens or push provider until AUTH-01; affects RM-01–RM-04, IN-04).
- `docs/backlog.csv`: RM-01 → In Progress; add `RM-01-APP` (Reminder settings screens, the
  zone-change preview and the travel prompt on the phone data layer; depends on RM-01, LOCAL-01) and `RM-01-REGEN` (Regenerate owner-local reminders
  after a time-zone change; depends on RM-01, RM-02, VC-02).
- `apps/mobile/AGENTS.md`: a "Data layer" bullet for `reminderPreferences` and the permission
  module.

## Tests (written first)

- **Criterion 1** (permission): undetermined → `requestPushPermission` calls `request` once and
  returns granted; denied returns `canOpenSettings`; denied without `canAskAgain` never prompts;
  already granted doesn't prompt; it never writes to the database; `pushState` for every
  combination, including revoked-outside-the-app → `'blocked'`.
- **Criterion 2** (preferences): defaults on a new owner and after migrating an existing one;
  each allowed value saves; disallowed leads (e.g. 120 minutes, 3 days) and bad times (`24:00`,
  `9:00`, `09:60`, `''`) give field errors, all fields at once; stale `version` → `CONFLICT` with
  current; unchanged save returns as is; one `change_log` row with field names only; rollback
  leaves no partial update.
- **Criterion 3** (zone change): preview for an unknown zone → field error; `nextDateOnlyDelivery`
  in the new zone; `owner.update` keeps working unchanged.
- **Travel**: `zonePrompt` returns the phone's zone on a mismatch, `null` when they match, `null`
  for an unknown phone zone, and `null` for the zone just declined; a different zone after a
  decline prompts again; returning to the owner's zone clears the decline; `declineZone` writes
  no `change_log` row and no `version`.
- **Daylight saving** (`resolveLocalTime`): a gap time moves to the next valid time
  (`America/New_York`, 2026-03-08 02:30 → 03:00 local, `'shifted'`); a repeated time gives the
  first instant (2026-11-01 01:30 → EDT instant, `'repeated'`); ordinary times `'none'`; a zone
  with a 30-minute shift (`Australia/Lord_Howe`); `observesDst` true for `Europe/Malta`, false
  for `Asia/Tokyo`.
- **Schema**: migration 0005 CHECKs (lead values, time format, one row per owner, `version`,
  `zone_prompt`);
  `change_log` rebuild keeps rows and the append-only triggers, and accepts
  `'reminder_preferences'`.
- **Isolation**: queries filter by `owner_id`; another owner's row is never read or updated.

## Left to the builder

File split inside `src/data/reminder-preferences`; helper names; how `resolveLocalTime` finds the
offset (search with `Intl.DateTimeFormat` parts is fine); exact field-error copy within PF-02's
tone; the exact `expo-notifications` calls for SDK 58.

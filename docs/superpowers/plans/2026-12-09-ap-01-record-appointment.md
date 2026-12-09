# AP-01 Record an Upcoming Appointment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can record a visit they arranged outside PawCare as a Planned appointment on the
phone data layer (`appointments.create` and `appointments.get`), with an overlap warning they
can continue past.

**Architecture:**
- Pure rules live in `@pawcare/core` (`appointment-rules.ts`): field limits, start and end, the
  overlap test, the overlap warning text and the saved-message copy.
- Migration 0012 adds `appointments`, mirroring the PostgreSQL baseline.
- A new repository in `apps/mobile/src/data/appointments` writes the `care_records` parent, the
  `appointments` row and one `change_log` row in one `db.write`.

**Tech Stack:** TypeScript, SQLite (`expo-sqlite`; tests on the Node connection), Vitest,
`@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-09-ap-01-record-appointment-design.md`; story
`docs/spec/epics/AP.md` (AP-01).

## Global Constraints

- **Diary, not booking:** nothing returned or written looks like a reservation, confirmation
  number or "confirmed" status. Status on create is always `PLANNED`.
- **Saved copy**, exported verbatim from core as `APPOINTMENT_SAVED_MESSAGE`:
  `Saved to your diary. Arrange or confirm this visit directly with your clinic`
- **Zone:** the appointment's own `timeZone` input, never the owner's. All local values (start
  date and time, `occurrence_date`, warning times) are in that zone.
- **Lengths** count code points after trimming (`normalizeOptionalText`). Optional text that is
  blank after trimming is stored as `NULL`.
- **Field copy** (core rule errors):
  - title: `Enter a title of 1–150 characters.`
  - providerName: `Enter a clinic or provider name of 1–150 characters.`
  - providerContact: `Keep contact details to 200 characters.`
  - location: `Keep the location to 500 characters.`
  - notes: `Keep notes to 2,000 characters.`
  - durationMinutes: `Enter a length of 1–480 minutes.`
  - start: the existing `checkReminderStart` messages (future, skipped time, repeated time).
- **Refusal order** for `create`: shape → `VALIDATION_FAILED`; malformed, unknown, archived or
  another owner's pet → `NOT_FOUND`; field rules → one `VALIDATION_FAILED` listing every field;
  overlap without `confirmOverlap: true` → `CONFIRMATION_REQUIRED`.
- **`change_log`:** `entity_type: 'care_record'`, `action: 'appointment.created'`, fields
  `['title','providerName','startsAt','endsAt','timeZone']` plus `'providerContact'`,
  `'location'`, `'notes'` when set, in that order. Never values.
- **No reminders** in this ticket (`RM-02-AP`); `schedule_version` stays 1.
- After editing `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests.
- Before calling it done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.

## Review Focus

1. **Visit zone with a different DST offset from today's:** entering `2027-07-15 09:00
   America/New_York` in December stores `13:00Z`, and `get` reads back `09:00` (Task 3).
2. **Duration across a clock change:** 60 minutes from `01:30 EARLIER` on `2027-11-07`
   (New York) ends 60 real minutes later; `durationMinutes` reads back `60`, computed from UTC
   (Task 3).
3. **Non-ASCII text:** a title of 150 emoji is accepted, 151 refused; the database CHECK agrees
   (Tasks 1 and 2).
4. **Whitespace:** `'   '` as title is a field error; `'   '` as location/contact/notes is stored
   as `NULL`, not refused (Tasks 1 and 3).
5. **A visit already in progress:** a Planned visit that started before now and ends after the
   new start still triggers the overlap warning; the overlap query does not filter on future
   starts (Task 4).

---

### Task 1: Core appointment rules

**Files:**
- Create: `packages/core/src/appointment-rules.ts`
- Create: `packages/core/src/appointment-rules.spec.ts`
- Modify: `packages/core/src/index.ts` (export everything below)

**Interfaces:**
- Consumes: `normalizeOptionalText`, `checkDate` (`pet-rules.ts`); `checkReminderStart`,
  `RepeatedChoice` (`custom-reminder-rules.ts`); `localDate` (`local-date.ts`);
  `localClockTime` (`zone-time.ts`); `RuleError`.
- Produces:
  - `APPOINTMENT_SAVED_MESSAGE: string`
  - `APPOINTMENT_MAX_MINUTES = 480`
  - `normalizeAppointmentTitle(v: string): string | RuleError`
  - `normalizeAppointmentProvider(v: string): string | RuleError`
  - `normalizeProviderContact(v: string): string | null | RuleError` (blank → `null`)
  - `normalizeAppointmentLocation(v: string): string | null | RuleError`
  - `normalizeAppointmentNotes(v: string): string | null | RuleError`
  - `checkDurationMinutes(v: number): number | RuleError` (integer 1–480)
  - `appointmentInterval(at: { date: string; time: string; repeated?: RepeatedChoice }, durationMinutes: number, zone: string, now: Date): { startsAt: string; endsAt: string } | RuleError`
  - `intervalsOverlap(a: { startsAt: string; endsAt: string }, b: { startsAt: string; endsAt: string }): boolean`
  - `localParts(instant: string, zone: string): { date: string; time: string }`
  - `overlapWarning(o: { title: string; startsAt: string; endsAt: string; timeZone: string }): string`

- [ ] **Step 0: Commit the design doc and the RM-04 backlog change already on the branch**

```bash
git add docs/superpowers/specs/2026-12-09-ap-01-record-appointment-design.md docs/superpowers/plans/2026-12-09-ap-01-record-appointment.md docs/backlog.csv
git commit -m "AP-01: Add the design and plan, and mark RM-04 done"
```

- [ ] **Step 1: Write the failing spec `appointment-rules.spec.ts`**

```ts
const NOW = new Date('2026-12-09T12:00:00Z');
it('exports the saved copy verbatim', () =>
  expect(APPOINTMENT_SAVED_MESSAGE).toBe(
    'Saved to your diary. Arrange or confirm this visit directly with your clinic'));
it('title: 1–150 code points, trimmed', () => {
  expect(normalizeAppointmentTitle('  Checkup ')).toBe('Checkup');
  expect(normalizeAppointmentTitle('🐶'.repeat(150))).toBe('🐶'.repeat(150));
  expect(normalizeAppointmentTitle('🐶'.repeat(151))).toEqual({ error: 'Enter a title of 1–150 characters.' });
  expect(normalizeAppointmentTitle('   ')).toEqual({ error: 'Enter a title of 1–150 characters.' });
});
it('provider: required 1–150', () => {
  expect(normalizeAppointmentProvider('x'.repeat(151))).toEqual({ error: 'Enter a clinic or provider name of 1–150 characters.' });
  expect(normalizeAppointmentProvider('')).toEqual({ error: 'Enter a clinic or provider name of 1–150 characters.' });
});
it('optional text: blank → null, limits 200/500/2000', () => {
  expect(normalizeProviderContact('  ')).toBeNull();
  expect(normalizeProviderContact('x'.repeat(200))).toBe('x'.repeat(200));
  expect(normalizeProviderContact('x'.repeat(201))).toEqual({ error: 'Keep contact details to 200 characters.' });
  expect(normalizeAppointmentLocation('x'.repeat(501))).toEqual({ error: 'Keep the location to 500 characters.' });
  expect(normalizeAppointmentNotes('x'.repeat(2000))).toBe('x'.repeat(2000));
  expect(normalizeAppointmentNotes('x'.repeat(2001))).toEqual({ error: 'Keep notes to 2,000 characters.' });
});
it.each([0, 481, 1.5, -1, Number.NaN])('duration %s is refused', (v) =>
  expect(checkDurationMinutes(v)).toEqual({ error: 'Enter a length of 1–480 minutes.' }));
it.each([1, 480])('duration %s is accepted', (v) => expect(checkDurationMinutes(v)).toBe(v));
it('interval: UTC start and end in the entered zone', () =>
  expect(appointmentInterval({ date: '2027-07-15', time: '09:00' }, 45, 'America/New_York', NOW))
    .toEqual({ startsAt: '2027-07-15T13:00:00.000Z', endsAt: '2027-07-15T13:45:00.000Z' }));
it('interval: skipped time refused, repeated time needs a choice', () => {
  expect(appointmentInterval({ date: '2027-03-14', time: '02:30' }, 30, 'America/New_York', NOW))
    .toEqual({ error: "This time doesn't exist on that date because the clocks changed. Choose another time." });
  expect(appointmentInterval({ date: '2027-11-07', time: '01:30' }, 30, 'America/New_York', NOW))
    .toEqual({ error: 'This time happens twice on that date. Choose the earlier or the later one.' });
  expect(appointmentInterval({ date: '2027-11-07', time: '01:30', repeated: 'EARLIER' }, 60, 'America/New_York', NOW))
    .toEqual({ startsAt: '2027-11-07T05:30:00.000Z', endsAt: '2027-11-07T06:30:00.000Z' });
  expect(appointmentInterval({ date: '2027-11-07', time: '01:30', repeated: 'LATER' }, 60, 'America/New_York', NOW))
    .toEqual({ startsAt: '2027-11-07T06:30:00.000Z', endsAt: '2027-11-07T07:30:00.000Z' });
});
it('interval: past start refused', () =>
  expect(appointmentInterval({ date: '2026-12-09', time: '07:00' }, 30, 'UTC', NOW))
    .toEqual({ error: 'Choose a time in the future.' }));
it('overlap: half-open intervals, touching does not overlap', () => {
  const a = { startsAt: '2027-01-01T10:00:00.000Z', endsAt: '2027-01-01T11:00:00.000Z' };
  expect(intervalsOverlap(a, { startsAt: '2027-01-01T10:59:00.000Z', endsAt: '2027-01-01T12:00:00.000Z' })).toBe(true);
  expect(intervalsOverlap(a, { startsAt: '2027-01-01T11:00:00.000Z', endsAt: '2027-01-01T12:00:00.000Z' })).toBe(false);
  expect(intervalsOverlap(a, { startsAt: '2027-01-01T09:00:00.000Z', endsAt: '2027-01-01T10:00:00.000Z' })).toBe(false);
});
it('overlap warning names the other visit in its own zone', () =>
  expect(overlapWarning({ title: 'Dental', startsAt: '2027-07-15T13:00:00.000Z',
    endsAt: '2027-07-15T14:00:00.000Z', timeZone: 'America/New_York' }))
    .toBe('This overlaps "Dental" on 2027-07-15, 09:00–10:00 (America/New_York). Save anyway?'));
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @pawcare/core test -- appointment-rules`
Expected: FAIL, module `./appointment-rules.js` not found.

- [ ] **Step 3: Implement `appointment-rules.ts`**

`appointmentInterval` checks the duration, then calls `checkReminderStart(at, zone, now)` and
adds `durationMinutes * 60_000` ms to the instant. `localParts` uses `localDate` and
`localClockTime`. Optional text is blank → `null`, otherwise `normalizeOptionalText` (same as
`medical-rules.ts`'s private `optionalText`; copy the two-line helper rather than export it).
The warning format is exactly
`This overlaps "{title}" on {start date}, {start time}–{end time} ({zone}). Save anyway?`, with
local values from `localParts` in the other visit's zone.

- [ ] **Step 4: Run, build and verify**

Run: `pnpm --filter @pawcare/core test && pnpm --filter @pawcare/core build && pnpm --filter @pawcare/core lint`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/appointment-rules.ts packages/core/src/appointment-rules.spec.ts packages/core/src/index.ts
git commit -m "AP-01: Add the shared appointment rules"
```

---

### Task 2: Migration 0012 `appointments`

**Files:**
- Create: `apps/mobile/src/data/migrations/0012-appointments.ts`
- Create: `apps/mobile/src/data/migrations/schema-0012.test.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts` (import and append `migration0012`)
- Modify: `apps/mobile/src/data/database.ts` (`TableName` gains `'appointments'`)

**Interfaces:**
- Produces: table `appointments` as below; `TableName` includes `'appointments'`.

- [ ] **Step 1: Write the failing `schema-0012.test.ts`**

Follow `schema-0010.test.ts` (seed owner + pet; an `add(cols)` helper that inserts a
`care_records` row of kind `APPOINTMENT` and then the `appointments` row). Valid base row:
title `'Checkup'`, provider_name `'Harbor Vet'`, starts `2027-01-10T09:00:00.000Z`, ends
`2027-01-10T09:30:00.000Z`, time_zone `'Asia/Manila'`. Cases, each `rejects` unless noted:

- the valid row inserts, with `status = 'PLANNED'` and `schedule_version = 1` by default;
- title `'   '`, title of 151 chars; 150 emoji title **accepted**;
- provider_name `''`; provider_contact `''` and 201 chars; location `''` and 501 chars;
  notes 2,001 chars (`''` notes accepted, as PostgreSQL does);
- ends = starts (0 min), ends = starts + 481 min; ends = starts + 480 min **accepted**;
- starts `'2027-01-10 09:00'` (not ISO with ms and `Z`);
- status `'BOOKED'`; status `'COMPLETED'` without outcome fields; `cancel_reason` on `PLANNED`;
- `pet_id` of another owner's pet (composite FK); a `care_records` parent of kind `MEDICAL`;
- `schedule_version = 0`.

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter mobile test -- schema-0012`
Expected: FAIL, `no such table: appointments`.

- [ ] **Step 3: Write `0012-appointments.ts`**

Header comment in the style of 0010: mirrors APPOINTMENTS in the PostgreSQL baseline
(`appointments_*_check`); `change_log` needs no rebuild because appointments log as
`care_record`. SQL:

```sql
CREATE TABLE appointments (
  record_id TEXT PRIMARY KEY CHECK (length(record_id) = 36),
  owner_id TEXT NOT NULL,
  pet_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'APPOINTMENT' CHECK (kind = 'APPOINTMENT'),
  title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 150),
  provider_name TEXT NOT NULL
    CHECK (length(trim(provider_name)) >= 1 AND length(provider_name) <= 150),
  provider_contact TEXT CHECK (provider_contact IS NULL OR length(provider_contact) BETWEEN 1 AND 200),
  location TEXT CHECK (location IS NULL OR length(location) BETWEEN 1 AND 500),
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  starts_at_utc TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', starts_at_utc) IS starts_at_utc),
  ends_at_utc TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', ends_at_utc) IS ends_at_utc),
  time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  status TEXT NOT NULL DEFAULT 'PLANNED'
    CHECK (status IN ('PLANNED','COMPLETED','CANCELED','MISSED')),
  cancel_reason TEXT,
  outcome_recorded_at TEXT,
  outcome_actor_id TEXT REFERENCES owners (id),
  schedule_version INTEGER NOT NULL DEFAULT 1 CHECK (schedule_version >= 1),
  UNIQUE (owner_id, pet_id, record_id, kind),
  UNIQUE (owner_id, pet_id, record_id),
  FOREIGN KEY (owner_id, pet_id, record_id, kind)
    REFERENCES care_records (owner_id, pet_id, id, kind),
  CHECK (ends_at_utc >= strftime('%Y-%m-%dT%H:%M:%fZ', starts_at_utc, '+1 minutes')
    AND ends_at_utc <= strftime('%Y-%m-%dT%H:%M:%fZ', starts_at_utc, '+480 minutes')),
  CHECK ((status IN ('COMPLETED','MISSED')
      AND outcome_recorded_at IS NOT NULL AND outcome_actor_id IS NOT NULL)
    OR (status IN ('PLANNED','CANCELED')
      AND outcome_recorded_at IS NULL AND outcome_actor_id IS NULL)),
  CHECK (cancel_reason IS NULL OR (status = 'CANCELED'
    AND length(trim(cancel_reason)) >= 1 AND length(cancel_reason) <= 500))
);
CREATE INDEX appointments_owner_start ON appointments (owner_id, starts_at_utc, record_id);
CREATE INDEX appointments_owner_pet_status_start
  ON appointments (owner_id, pet_id, status, starts_at_utc);
```

- [ ] **Step 4: Run the schema tests**

Run: `pnpm --filter mobile test -- migrations open.test`
Expected: PASS, including `schema.test.ts` and `open.test.ts` (they read `LATEST_VERSION`).

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/data/migrations apps/mobile/src/data/database.ts
git commit -m "AP-01: Add the appointments table"
```

---

### Task 3: `appointments.create` and `appointments.get`

**Files:**
- Create: `apps/mobile/src/data/appointments/appointment-input.ts`
- Create: `apps/mobile/src/data/appointments/appointment-repository.ts`
- Create: `apps/mobile/src/data/appointments/appointment-create.test.ts`
- Modify: `apps/mobile/src/data/types.ts` (types below)
- Modify: `apps/mobile/src/data/care-records/care-record.ts` (`insertCareRecord` `kind` union
  gains `'APPOINTMENT'`)
- Modify: `apps/mobile/src/data/open.ts` (`PawCareData.appointments`, wired with
  `createAppointmentRepository(db, deps, ownerId)`)
- Modify: `apps/mobile/src/data/testing/test-data.ts` (`openTestData` return type and value)
- Modify: `apps/mobile/src/data/index.ts` (export the types below)

**Interfaces:**
- Consumes: Task 1's rules; Task 2's table; `readActivePet`, `readOwnedPetId`,
  `insertCareRecord`; `recordChange`; `notFound`, `validationFailed`; `UUID`.
- Produces (in `types.ts`):

```ts
export type AppointmentStatus = 'PLANNED' | 'COMPLETED' | 'CANCELED' | 'MISSED';
export interface Appointment {
  id: string; petId: string; title: string; providerName: string;
  providerContact: string | null; location: string | null; notes: string | null;
  startsAt: string; endsAt: string; timeZone: string;
  localStartDate: string; localStartTime: string; durationMinutes: number;
  status: AppointmentStatus; provenance: 'OWNER_ENTERED'; version: number;
  createdAt: string; updatedAt: string;
}
export interface CreateAppointmentInput {
  petId: string; title: string; providerName: string;
  providerContact?: string | null; location?: string | null; notes?: string | null;
  startDate: string; startTime: string; timeZone: string; durationMinutes: number;
  repeated?: 'EARLIER' | 'LATER'; confirmOverlap?: boolean;
}
```

- `AppointmentRepository { create(input: CreateAppointmentInput): Promise<Appointment>; get(id: string): Promise<Appointment> }`
- `createAppointmentRepository(db: Database, deps: DataDeps, ownerId: string): AppointmentRepository`

- [ ] **Step 1: Write the failing `appointment-create.test.ts`**

Setup as in `custom-reminder-create.test.ts`: `openReadyTestData({ now: NOW })` with
`NOW = 2026-12-09T12:00:00Z` (owner zone `Asia/Manila`), one pet. A `valid` input:
`{ petId, title: 'Annual checkup', providerName: 'Harbor Vet', startDate: '2027-07-15',
startTime: '09:00', timeZone: 'America/New_York', durationMinutes: 45 }`. Tests:

- `saves one Planned appointment`: result has `status 'PLANNED'`, `provenance
  'OWNER_ENTERED'`, `version 1`, `startsAt '2027-07-15T13:00:00.000Z'`, `endsAt
  '2027-07-15T13:45:00.000Z'`, `timeZone 'America/New_York'`, `localStartDate '2027-07-15'`,
  `localStartTime '09:00'`, `durationMinutes 45`, optional fields `null`; one `care_records` row
  `kind 'APPOINTMENT'`, `occurrence_date '2027-07-15'`; one `change_log` row with
  `action 'appointment.created'`, `fields '["title","providerName","startsAt","endsAt","timeZone"]'`.
- `keeps optional fields, blank ones as null`: contact `'+1 555 0100'`, location `'12 Pier St'`,
  notes `'Bring records'` round-trip; `'   '` for each stores `null` and they're absent from
  `fields`.
- `returns nothing booking-like`: `Object.keys(created).sort()` equals the `Appointment` keys
  exactly.
- `lists every field error together`: title `''`, providerName 151 chars, durationMinutes `0`
  → one `VALIDATION_FAILED` with `fields.title`, `fields.providerName`, `fields.durationMinutes`.
- `refuses past, skipped and ambiguous times` (field `startTime`, messages from Global
  Constraints); `repeated: 'LATER'` on `2027-11-07 01:30` saves `startsAt
  '2027-11-07T06:30:00.000Z'`.
- `reads duration from UTC across the fall-back`: `2027-11-07 01:30 EARLIER`, 60 min → `get`
  returns `durationMinutes 60`, `localStartTime '01:30'`.
- `refuses an invalid zone` (`'Mars/Base'`) on `timeZone` with `checkTimeZone`'s message.
- `refuses shape`: unknown key → `NOT_ALLOWED`; `durationMinutes: '45'` → `INVALID`;
  missing `startDate` → `REQUIRED`; `repeated: 'BOTH'` and `confirmOverlap: 'yes'` → `INVALID`.
- `archived, unknown, malformed and other owner's pets are NOT_FOUND` (use `addOtherOwnerPet`
  and an `UPDATE pets SET archived_at`).
- `writes nothing when a step fails`: deps whose `newId` returns a valid ID first and `'bad'`
  next (the `change_log` id CHECK fails) → rejects; `care_records` and `appointments` counts 0.
- `get`: returns the created appointment; archived pet's appointment still returned;
  unknown, malformed and the other owner's appointment (insert one directly) → `NOT_FOUND`.

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter mobile test -- appointment-create`
Expected: FAIL, cannot resolve `./appointment-repository`.

- [ ] **Step 3: Implement `parseCreateAppointmentInput(input: unknown): CreateAppointmentInput`**

As `parseCreateCustomReminderInput`: allowed keys are the `CreateAppointmentInput` fields;
`petId`, `title`, `providerName`, `startDate`, `startTime`, `timeZone` required strings;
`durationMinutes` required `number`; optional text `string | null`; `repeated` `'EARLIER' |
'LATER'`; `confirmOverlap` boolean.

- [ ] **Step 4: Implement the repository**

`create`: parse → `db.write(['care_records','appointments','change_log'], …)` → inside it
`readActivePet` (`NOT_FOUND`), then every core rule, collecting all field errors (zone error
on `timeZone`; `checkDate(startDate)` on `startDate`; `checkDurationMinutes` on
`durationMinutes`; any other `appointmentInterval` error on `startTime`). Call
`appointmentInterval` only when the zone, date and duration are valid. Then insert parent (`occurrenceDate` = `localParts(startsAt, zone).date`),
subtype and change log, and read the row back. `get`: `UUID` test, then one `SELECT` joining
`care_records` (for `version`, `provenance`, `created_at`, `updated_at`) filtered by
`owner_id`. Map rows with `localParts` and `durationMinutes = (end − start) / 60_000`. Leave
the overlap check to Task 4.

- [ ] **Step 5: Run the tests, typecheck and lint**

Run: `pnpm --filter mobile test -- appointment && pnpm --filter mobile typecheck && pnpm --filter mobile lint`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/mobile/src/data
git commit -m "AP-01: Record a Planned appointment on the phone"
```

---

### Task 4: Overlap warning and Continue

**Files:**
- Modify: `apps/mobile/src/data/errors.ts`
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts`
- Modify: `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts` (`AppointmentOverlap`)
- Create: `apps/mobile/src/data/appointments/appointment-overlap.test.ts`

**Interfaces:**
- Consumes: Task 1's `intervalsOverlap`, `overlapWarning`, `localParts`.
- Produces:
  - `confirmationRequired(warnings: FieldErrors, extra: Record<string, unknown> = {}): DataError`
    with `details = { warnings, ...extra }` (existing callers unchanged).
  - `interface AppointmentOverlap { id: string; title: string; localStartDate: string; localStartTime: string; localEndDate: string; localEndTime: string; timeZone: string }`
  - `CONFIRMATION_REQUIRED` details: `{ warnings: { startTime: string[] }, overlaps: AppointmentOverlap[] }`, overlaps sorted by `startsAt`, then `id`.

- [ ] **Step 1: Write the failing `appointment-overlap.test.ts`**

- `warns on an overlapping Planned visit for the same pet`: create A (09:00–09:45 New York),
  then B at 09:30 → `CONFIRMATION_REQUIRED`; `warnings.startTime` is
  `['This overlaps "Annual checkup" on 2027-07-15, 09:00–09:45 (America/New_York). Save anyway?']`;
  `overlaps[0].id` is A's; no second row written.
- `saves with confirmOverlap`: same B with `confirmOverlap: true` → saved, two appointments.
- `an identical second save warns` (double tap): resend `valid` → `CONFIRMATION_REQUIRED`.
- `touching visits don't warn`: B starts at A's end.
- `another pet's visit doesn't warn`.
- `non-Planned visits don't warn`: set A's `status = 'CANCELED'` directly → no warning.
- `a visit in progress still warns`: insert a Planned row directly with start
  `2026-12-09T11:00:00.000Z`, end `13:00` (before `NOW`), then create one at `12:30Z` (UTC zone)
  → warns.
- `field errors come before the overlap`: overlapping B with an invalid title →
  `VALIDATION_FAILED`, not `CONFIRMATION_REQUIRED`.

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter mobile test -- appointment-overlap`
Expected: FAIL, the overlapping create saves.

- [ ] **Step 3: Implement**

Extend `confirmationRequired`. In `create`, after the field rules pass and inside the same
write, select the pet's `PLANNED` rows (`owner_id`, `pet_id`, `status`) where
`starts_at_utc < :endsAt AND ends_at_utc > :startsAt` (uses the
`appointments_owner_pet_status_start` index); unless `confirmOverlap === true`, throw with one
`overlapWarning` per row and the `overlaps` list.

- [ ] **Step 4: Run all data tests**

Run: `pnpm --filter mobile test && pnpm --filter mobile typecheck`
Expected: PASS (vaccine and medical warning tests unchanged).

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/data
git commit -m "AP-01: Warn about overlapping visits before saving"
```

---

### Task 5: Contract docs, backlog and full check

**Files:**
- Modify: `apps/mobile/AGENTS.md` (Data layer section: an `appointments` bullet)
- Modify: `docs/backlog.csv`
- Modify: `docs/decisions.md` (Log)

- [ ] **Step 1: Document the contract** in `apps/mobile/AGENTS.md`, after the `customReminders`
  bullet: `appointments.create({ … })` and `get(id)`; the refusal order; the
  `CONFIRMATION_REQUIRED` details and resend with `confirmOverlap: true`; show
  `APPOINTMENT_SAVED_MESSAGE` from `@pawcare/core` only after `create` resolves; `timeZone` is
  an explicit input the screen may prefill with the owner's zone and should display; `repeated`
  only when the time happens twice; watch `['appointments', 'care_records', 'pets']`; no
  reminders yet (`RM-02-AP`).
- [ ] **Step 2: Backlog**: set AP-01 to `In Review`; add the row
  `AP-01-APP,Appointment form and saved message on the phone data layer,Task,AP,High,Proposed,AP-01 LOCAL-01,docs/spec/epics/AP.md`
  after AP-01.
- [ ] **Step 3: Decision log**: a `2026-12-09 — Recording an appointment (AP-01)` entry: data
  layer only, reminders in `RM-02-AP`; overlap is same pet, Planned, half-open intervals,
  touching allowed, warning with explicit Continue; no request ID on the phone, a double tap
  stops at the overlap warning; the zone is the entered one, not the owner's.
- [ ] **Step 4: Full check**

Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`
Expected: all PASS (`test:e2e` needs the Postgres container: `docker compose up -d`).

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/AGENTS.md docs/backlog.csv docs/decisions.md
git commit -m "AP-01: Document the appointment contract"
```

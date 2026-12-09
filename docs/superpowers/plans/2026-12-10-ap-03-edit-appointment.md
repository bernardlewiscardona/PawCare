# AP-03 Edit or Reschedule a Diary Appointment — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `appointments.update(input)` on the phone data layer: a partial, version-checked edit of a
Planned visit that keeps its ID, where only a moved start must be in the future.

**Architecture:** A merge helper (`appointment-update.ts`) turns the stored visit plus the sent
fields into the next values and the changed field names, applying the AP-01 rules from
`@pawcare/core`. `createAppointmentRepository().update` re-reads the visit inside one `db.write`,
checks status and version, runs the overlap check (excluding the visit itself), writes
`care_records` + `appointments` + `change_log`, and returns the visit. Reminders need no code: the
reminder pass watches `appointments` and its key holds the start.

**Tech Stack:** TypeScript, expo-sqlite via the `Database`/`SqlConnection` wrappers, Vitest,
`@pawcare/core` (ESM, consumed from `dist`).

**Spec:** `docs/superpowers/specs/2026-12-10-ap-03-edit-appointment-design.md` (approved) and
`docs/spec/epics/AP.md` (AP-03). Read both before starting.

## Global Constraints

- Copy, verbatim: `APPOINTMENT_UPDATED_MESSAGE` = `This updates your diary only. Contact your clinic to arrange the change.`
- Not-planned conflict message: `This visit is no longer planned, so it can't be changed.`
- Stale conflict message: `This visit was changed elsewhere. Review the latest version and try again.`
- Error order: shape (`VALIDATION_FAILED`) → `NOT_FOUND` → not Planned (`CONFLICT`) → stale version (`CONFLICT`) → every field error together (`VALIDATION_FAILED`) → overlap (`CONFIRMATION_REQUIRED`).
- "The start moves" = the resulting local start date, start time or time zone differs from the stored ones (user's choice A). Duration is a detail: it moves the end only.
- Pet is immutable: `petId` in the input is a shape error (`NOT_ALLOWED`).
- No migration, no reminder code, no API change, no screens (`AP-03-APP`).
- After editing `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests/typecheck.
- Commits: `AP-03: <imperative summary>`, no Claude trailers.
- Before calling the work done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.

## Review Focus

1. **A form that resends every field unchanged** (the edit screen sends the whole form): on a Needs Update visit this must not trip the future-start rule, write anything, bump the version or raise the overlap the visit already had. Test: Task 3, "treats an unchanged start sent back as no move".
2. **Moving only the time of a visit dated yesterday** (Needs Update): the error is on `startDate` ("Choose today or a later date."), not a confusing time error. Test: Task 3.
3. **Picking the other occurrence of a repeated hour** (`repeated` sent with the same date, time and zone on a future visit): it moves the start to the other instant; on a past visit it is ignored. Test: Task 3.
4. **Blank optional text** (`location: '   '`) clears to `null` and is logged as changed; a blank `title` is a field error, never cleared. Test: Task 2.
5. **An archived pet's Needs Update visit**: `update` is `NOT_FOUND` while `get` still returns it. Test: Task 2.

---

### Task 1: Update input shape, type and the diary-only copy

**Files:**
- Modify: `packages/core/src/appointment-rules.ts` (after `APPOINTMENT_SAVED_MESSAGE`), `packages/core/src/index.ts:92` (export), `packages/core/src/appointment-rules.spec.ts`
- Modify: `apps/mobile/src/data/types.ts` (after `CreateAppointmentInput`, ~line 635), `apps/mobile/src/data/index.ts:59` (export the type)
- Modify: `apps/mobile/src/data/appointments/appointment-input.ts`
- Create: `apps/mobile/src/data/appointments/appointment-update-input.test.ts`

**Interfaces:**
- Produces: `APPOINTMENT_UPDATED_MESSAGE: string` from `@pawcare/core`.
- Produces in `types.ts`:
  ```ts
  export interface UpdateAppointmentInput {
    id: string;
    /** The version you last read; a stale one is `CONFLICT`. */
    version: number;
    title?: string;
    providerName?: string;
    /** `null` or blank clears it. */
    providerContact?: string | null;
    location?: string | null;
    notes?: string | null;
    /** `YYYY-MM-DD` / `HH:MM` in `timeZone` (the stored zone when omitted). */
    startDate?: string;
    startTime?: string;
    timeZone?: string;
    /** Whole minutes, 1–480. */
    durationMinutes?: number;
    repeated?: 'EARLIER' | 'LATER';
    confirmOverlap?: boolean;
  }
  ```
- Produces: `parseUpdateAppointmentInput(input: unknown): UpdateAppointmentInput` in `appointment-input.ts`.

- [ ] **Step 1: Write the failing tests**

  In `appointment-rules.spec.ts`: `expect(APPOINTMENT_UPDATED_MESSAGE).toBe('This updates your diary only. Contact your clinic to arrange the change.')`.

  In `appointment-update-input.test.ts` (`describe('appointments: update input shape')`), each asserting `VALIDATION_FAILED` and `details.fields`:
  - `accepts id, version and any subset of fields` → returns the input unchanged for `{ id, version: 1, notes: null, durationMinutes: 60 }`.
  - `requires id and version` → `{}` gives the same `id`/`version` errors as `parseUpdateMedicalEventInput({})` (`checkIdAndVersion`).
  - `refuses petId and unknown keys` → `{ id, version: 1, petId: 'x', status: 'CANCELED' }` → `fields.petId = [NOT_ALLOWED]`, `fields.status = [NOT_ALLOWED]`.
  - `refuses null title and providerName` → both `[INVALID]`.
  - `refuses wrong types` → `startDate: 5`, `durationMinutes: '45'`, `location: 3`, `confirmOverlap: 'yes'` each `[INVALID]`.
  - `refuses repeated other than EARLIER or LATER` → `repeated: 'BOTH'` → `[INVALID]`.

- [ ] **Step 2: Run and see them fail**

  Run: `pnpm --filter @pawcare/core test appointment-rules && pnpm --filter mobile test appointment-update-input`
  Expected: FAIL (`APPOINTMENT_UPDATED_MESSAGE` and `parseUpdateAppointmentInput` not exported).

- [ ] **Step 3: Implement**

  Add the constant (with a one-line doc: shown after an edit, verbatim, AP-03) and export it from `index.ts`. Build core: `pnpm --filter @pawcare/core build`. Add the type and export it from `src/data/index.ts`. In `appointment-input.ts`, write `parseUpdateAppointmentInput` like `parseUpdateMedicalEventInput`: `rejectUnknown(record, ['id', 'version', ...ALLOWED.filter((k) => k !== 'petId')], errors)`, `checkIdAndVersion` (import from `../medical/medical-input`), then the create rules for present keys only (strings for `title`, `providerName`, `startDate`, `startTime`, `timeZone`; number for `durationMinutes`; string-or-null for the three optional texts; the same `repeated` and `confirmOverlap` checks). Share the `repeated`/`confirmOverlap`/optional-text checks with `parseCreateAppointmentInput` rather than copying them.

- [ ] **Step 4: Run and see them pass**

  Run: `pnpm --filter @pawcare/core test && pnpm --filter mobile test appointment`
  Expected: PASS, including the existing create tests.

- [ ] **Step 5: Commit**

  ```bash
  git add packages/core/src apps/mobile/src/data/types.ts apps/mobile/src/data/index.ts apps/mobile/src/data/appointments/appointment-input.ts apps/mobile/src/data/appointments/appointment-update-input.test.ts
  git commit -m "AP-03: Accept an appointment edit and add the diary-only message"
  ```

### Task 2: Edit a visit's details and length (the start stays)

**Files:**
- Create: `apps/mobile/src/data/appointments/appointment-update.ts`
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts`
- Create: `apps/mobile/src/data/appointments/appointment-update.test.ts`

**Interfaces:**
- Consumes: `UpdateAppointmentInput`, `parseUpdateAppointmentInput` (Task 1); `seedAppointment` from `appointment-test-setup.ts`.
- Produces in `appointment-update.ts`:
  ```ts
  export type AppointmentField =
    | 'title' | 'providerName' | 'providerContact' | 'location' | 'notes'
    | 'startsAt' | 'endsAt' | 'timeZone';
  export interface AppointmentChanges {
    next: Pick<Appointment, AppointmentField>;
    /** Changed fields, in the order above (the change log's `fields`). */
    fields: AppointmentField[];
    startMoved: boolean;
  }
  /** Throws one VALIDATION_FAILED listing every field error. */
  export function mergeAppointmentUpdate(
    current: Appointment, dto: UpdateAppointmentInput, now: Date,
  ): AppointmentChanges;
  ```
  In this task `startMoved` is always `false` and `startDate`/`startTime`/`timeZone`/`repeated` are ignored; Task 3 fills them in.
- Produces on `AppointmentRepository`: `update(input: UpdateAppointmentInput): Promise<Appointment>` (doc comment states the error order from Global Constraints and that reminders follow the visit).
- Changes `checkOverlap(c, ownerId, petId, interval: { startsAt: string; endsAt: string }, confirmed: boolean, exceptId: string | null)`: adds `AND (? IS NULL OR record_id <> ?)`. `create` passes `null`.

- [ ] **Step 1: Write the failing tests** in `appointment-update.test.ts`

  Setup: `NOW = new Date('2026-12-09T12:00:00Z')`, `openReadyTestData({ now: NOW })`, pet Mochi. `future` = `appointments.create(valid)` with the same `valid` input as `appointment-create.test.ts` (2027-07-15 09:00 America/New_York, 45 min → `startsAt` `2027-07-15T13:00:00.000Z`). `past` = `seedAppointment(db, ownerId, { petId, startsAt: '2026-12-08T15:00:00.000Z' })` (30 min, UTC, so Needs Update). To pass a different clock for `updatedAt`, build a repository with `createAppointmentRepository(db, { ...deps, now: () => LATER }, ownerId)` where `LATER = new Date('2026-12-09T13:00:00Z')`.

  `describe('appointments: update details')`:
  - `keeps the ID and returns the latest details` → `update({ id, version: 1, title: ' Dental check ', notes: 'Fasting from 8' })` resolves to `{ id: future.id, title: 'Dental check', notes: 'Fasting from 8', startsAt: '2027-07-15T13:00:00.000Z', version: 2, updatedAt: LATER.toISOString(), createdAt: NOW.toISOString() }`; `get(id)` equals the result.
  - `logs only the changed fields` → `change_log` row for the edit: `action: 'appointment.updated'`, `entity_version: 2`, `fields` JSON `["title","notes"]` (match how `appointment-create.test.ts` reads `fields`).
  - `edits a Needs Update visit and keeps its past start` → on `past`: `update({ id, version: 1, providerName: 'Bay Clinic', location: 'Pier 3' })` → `startsAt: '2026-12-08T15:00:00.000Z'`, `status: 'PLANNED'`, `version: 2`.
  - `changes a past visit's length without moving it` → on `past`: `durationMinutes: 90` → `startsAt` unchanged, `endsAt: '2026-12-08T16:30:00.000Z'`, `durationMinutes: 90`; logged `["endsAt"]`.
  - `clears optional text with null or blank` → seed/create with `location: 'Pier 3'`, `notes: 'x'`; `update({ location: '   ', notes: null })` → both `null`; logged `["location","notes"]`.
  - `refuses a blank title and lists every field error together` → `title: '  '`, `durationMinutes: 0`, `location: 'x'.repeat(501)` → `VALIDATION_FAILED` with `title`, `durationMinutes`, `location` all present; row unchanged (`version` still 1).
  - `writes nothing when nothing changed` → `update({ id, version: 1, title: 'Annual checkup' })` returns `version: 1`, `updatedAt: NOW`; no `appointment.updated` log row.
  - `refuses a stale version with the current visit` → after one edit (version 2), `update({ id, version: 1, notes: 'y' })` → `CONFLICT`, message the stale text, `details.current.version === 2`, `details.current.notes` is the first edit's value.
  - `refuses a visit that is no longer planned` → for each of `CANCELED`, `COMPLETED`, `MISSED` seeded rows: `CONFLICT`, message the not-planned text, `details.current.status` the seeded status. Checked before the version (send a wrong `version`, still the not-planned message).
  - `hides an archived pet's visit` → archive the pet (same helper as the create test) after seeding `past`: `update` → `NOT_FOUND`; `get(past)` still resolves.
  - `hides other owners' and unknown visits` → `addOtherOwnerPet` + a seeded visit for that owner, a random UUIDv7, and `'not-a-uuid'` → each `NOT_FOUND`.
  - `warns when a new length overlaps another visit` → `future` (13:00–13:45Z) and a second Planned visit for Mochi seeded at `2027-07-15T14:00:00.000Z`; `durationMinutes: 90` → `CONFIRMATION_REQUIRED`, `details.overlaps[0].id` is the second visit, `details.warnings.startTime` has one entry; resend with `confirmOverlap: true` → saved.
  - `never overlaps itself` → `durationMinutes: 60` with no other visits → saved (no warning).
  - `does not warn about an overlap a details-only edit leaves alone` → two overlapping visits saved with `confirmOverlap: true`; `update` of one with `notes: 'z'` → saved.

- [ ] **Step 2: Run and see them fail**

  Run: `pnpm --filter mobile test appointment-update.test`
  Expected: FAIL (`update` is not a function).

- [ ] **Step 3: Implement `mergeAppointmentUpdate` (details and duration)**

  Start `next` from `current`. Normalize each sent text field with the core rule (`normalizeAppointmentTitle`, `normalizeAppointmentProvider`, `normalizeProviderContact`, `normalizeAppointmentLocation`, `normalizeAppointmentNotes`; `null` → `null`). A sent `durationMinutes` runs `checkDurationMinutes`; when valid, `next.endsAt = startsAt + duration` in real minutes (ISO with milliseconds). Collect all errors into one `validationFailed`. `fields` = the field order filtered by `next[f] !== current[f]`. Move the shared field-error collector out of `normalizeAppointment` if that keeps create and update on one path.

- [ ] **Step 4: Implement `update` in the repository**

  `parseUpdateAppointmentInput`, then `db.write(['care_records', 'appointments', 'change_log'], …)`:
  1. Read with `SELECT_APPOINTMENT` joined to `pets` with `p.archived_at IS NULL` (a `readActiveAppointment(c, ownerId, id)` helper; malformed ID → `undefined`). Missing → `notFound()`.
  2. `status !== 'PLANNED'` → `conflict(NOT_PLANNED_MESSAGE, current)`; `version !== dto.version` → `conflict(CONFLICT_MESSAGE, current)` (module-level constants with the Global Constraints text).
  3. `mergeAppointmentUpdate(current, dto, deps.now())`; empty `fields` → return `current`.
  4. If `fields` includes `startsAt` or `endsAt` → `checkOverlap(…, next, dto.confirmOverlap === true, current.id)`.
  5. `UPDATE care_records SET occurrence_date = ?, version = version + 1, updated_at = ? WHERE owner_id = ? AND id = ? AND version = ?` with `occurrence_date = localParts(next.startsAt, next.timeZone).date`; `changes === 0` → stale `conflict`.
  6. `UPDATE appointments SET title, provider_name, provider_contact, location, notes, starts_at_utc, ends_at_utc, time_zone = ?…, schedule_version = schedule_version + ? WHERE owner_id = ? AND record_id = ?`, passing `startMoved ? 1 : 0`.
  7. `recordChange` with `entityType: 'care_record'`, `entityVersion: current.version + 1`, `action: 'appointment.updated'`, `fields`.
  8. Return `toAppointment` of the re-read row.

- [ ] **Step 5: Run and see them pass**

  Run: `pnpm --filter mobile test appointment`
  Expected: PASS (new tests plus the existing create, overlap, get and list tests).

- [ ] **Step 6: Commit**

  ```bash
  git add apps/mobile/src/data/appointments
  git commit -m "AP-03: Edit a diary appointment's details and length"
  ```

### Task 3: Reschedule a visit (the start moves)

**Files:**
- Modify: `apps/mobile/src/data/appointments/appointment-update.ts`
- Create: `apps/mobile/src/data/appointments/appointment-reschedule.test.ts`

**Interfaces:**
- Consumes: `mergeAppointmentUpdate`, `AppointmentChanges`, `appointments.update` (Task 2); the reminder setup pattern from `reminders/appointment-reminders.test.ts` (`createRemindersRepository(...).reconcile()`, the `rows`/`pending` queries, `appointmentKey`).
- Produces: `mergeAppointmentUpdate` now sets `startMoved` and the start/zone fields. No signature change.

- [ ] **Step 1: Write the failing tests** in `appointment-reschedule.test.ts`

  Same `NOW` and fixtures as Task 2. `describe('appointments: reschedule')`:
  - `moves a visit to a new future time and keeps its ID` → `future`, `startTime: '10:30'` → `startsAt: '2027-07-15T14:30:00.000Z'`, `endsAt: '2027-07-15T15:15:00.000Z'`, `localStartTime: '10:30'`, `version: 2`; logged `["startsAt","endsAt"]`; `appointments.schedule_version` read by SQL is `2`.
  - `moves the date and the record's occurrence date` → `startDate: '2027-07-20'` → `localStartDate: '2027-07-20'`; `care_records.occurrence_date` is `'2027-07-20'`.
  - `moves a Needs Update visit back to Upcoming` → `past`, `startDate: '2026-12-10'`, `startTime: '09:00'` (UTC) → `startsAt: '2026-12-10T09:00:00.000Z'`; `list({ view: 'UPCOMING' })` contains it, `list({ view: 'NEEDS_UPDATE' })` doesn't.
  - `refuses a moved start in the past` → `future`, `startDate: '2026-12-08'` → `VALIDATION_FAILED`, `fields.startDate = ['Choose today or a later date.']`; `future`, `startDate: '2026-12-09'`, `startTime: '06:00'` (America/New_York, before 07:00 local now) → error on `startTime`.
  - `reports a time-only move of a visit dated yesterday on the date` → `past` (2026-12-08), `startTime: '18:00'` → `fields.startDate = ['Choose today or a later date.']`.
  - `treats an unchanged start sent back as no move` → `past`, send `startDate: '2026-12-08'`, `startTime: '15:00'`, `timeZone: 'UTC'`, `durationMinutes: 30`, `title: 'Checkup'`, `providerName: 'Harbor Vet'` (all as stored) → returns `version: 1`, no log row; with an overlapping Planned visit seeded at the same time, still no warning.
  - `refuses a time skipped by the clock change and asks which repeated time` → `future`, `timeZone: 'America/New_York'`, `startDate: '2027-03-14'`, `startTime: '02:30'` → error on `startTime`; `startDate: '2027-11-07'`, `startTime: '01:30'` without `repeated` → error on `startTime`; with `repeated: 'LATER'` → `startsAt: '2027-11-07T06:30:00.000Z'`.
  - `moves to the other occurrence of a repeated time` → a visit saved at `2027-11-07` `01:30` `repeated: 'EARLIER'` (`05:30Z`); `update({ repeated: 'LATER' })` alone → `startsAt: '2027-11-07T06:30:00.000Z'`, logged `["startsAt","endsAt"]`.
  - `ignores repeated on a past visit` → `past`, `update({ repeated: 'LATER', notes: 'n' })` → saved, `startsAt` unchanged.
  - `moves the instant when only the zone changes` → `future` (09:00 New York), `timeZone: 'Europe/London'` → `startsAt: '2027-07-15T08:00:00.000Z'`, `localStartTime: '09:00'`; logged `["startsAt","endsAt","timeZone"]`.
  - `refuses an unknown zone` → `timeZone: 'Mars/Base'` → error on `timeZone` (the core `checkTimeZone` message).
  - `warns when the new time overlaps another visit` → second Planned visit at `2027-07-16T13:00:00.000Z`; `startDate: '2027-07-16'` → `CONFIRMATION_REQUIRED`.
  - `doesn't raise schedule_version for a length change` → `durationMinutes: 60` → `schedule_version` still `1`.

  `describe('appointments: reschedule and reminders')` (24-hour lead default; reminder pass at `NOW`):
  - `replaces the pending reminder with one for the new start` → create a visit 48 h after `NOW`, `reconcile()`; `update` its `startTime` 2 h later; `reconcile()` → the old key's occurrence is no longer `PENDING`; exactly one `PENDING` row, `occurrence_key === appointmentKey(id, newStartsAt)`, `trigger_at_utc` = new start − 1440 min.
  - `adds no reminder after a details edit of a past visit` → `past`, `update({ notes: 'n' })`, `reconcile()` → no reminder rows for it.

- [ ] **Step 2: Run and see them fail**

  Run: `pnpm --filter mobile test appointment-reschedule`
  Expected: FAIL (start fields are ignored, so the start never moves).

- [ ] **Step 3: Extend `mergeAppointmentUpdate` with the start**

  ```text
  zone   = dto.timeZone sent ? checkTimeZone(dto.timeZone) (error on timeZone) : current.timeZone
  date   = dto.startDate ?? current.localStartDate
  time   = dto.startTime ?? current.localStartTime
  moved  = date !== current.localStartDate || time !== current.localStartTime || zone !== current.timeZone
  if !moved and dto.repeated sent and current.startsAt > now:
      resolve appointmentInterval({ date, time, repeated }, duration, zone, now);
      moved = resolved.startsAt !== current.startsAt      (an error here is reported on startTime)
  if moved:
      checkAppointmentDate(date, zone, now)               → error on startDate (stop there)
      appointmentInterval({ date, time, repeated: dto.repeated }, duration, zone, now)
                                                          → error on startTime
      next.startsAt / next.endsAt / next.timeZone from the result; startMoved = true
  else: start stays (Task 2 behaviour; a sent repeated is ignored)
  ```
  `duration` is the merged duration; skip the start rules when the zone or duration already failed (as `normalizeAppointment` does). All errors still go into the one `VALIDATION_FAILED`.

- [ ] **Step 4: Run and see them pass**

  Run: `pnpm --filter mobile test appointment && pnpm --filter mobile test reminders`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/appointments
  git commit -m "AP-03: Reschedule a diary appointment to a future time"
  ```

### Task 4: Contract notes, decision, backlog and full verification

**Files:**
- Modify: `apps/mobile/AGENTS.md` (the `appointments` bullets, ~line 70–71)
- Modify: `docs/decisions.md` (append a dated entry after the 2026-12-09 ones)
- Modify: `docs/backlog.csv` (AP-03 → `In Review`; add `AP-03-APP` after line 43)
- Modify: `docs/superpowers/specs/2026-12-10-ap-03-edit-appointment-design.md` (status line)

- [ ] **Step 1: Write the contract note**

  New bullet `appointments.update` (AP-03) in `AGENTS.md`, covering these points:
  - The input, and that only changed fields need sending (resending the whole form is fine).
  - Show `APPOINTMENT_UPDATED_MESSAGE` verbatim on the edit form and after saving.
  - Only a new date, time or zone must be in the future. Duration and text edits keep a passed start.
  - The error order.
  - Both `CONFLICT`s carry `details.current`. Show them for review and reload; for a not-planned visit, show it read-only.
  - The overlap warning and its Continue, as in `create`.
  - `petId` can't change (cancel and re-create, AP-04).
  - An archived pet's visit is `NOT_FOUND`.
  - Reminders follow the visit with no call.
  - Watch the same tables as `get`.

  In the RM-02-AP sentence, change "moving a visit (AP-03–AP-05)" so it names `update`.

- [ ] **Step 2: Decision, backlog and design status**

  Decision entry: `2026-12-10 — Editing and rescheduling an appointment (AP-03), approved by the user with the design.` Record:
  - The user's choice A: start date, time or zone moves the visit; duration is a detail.
  - Our calls: `petId` is a shape error; the two conflict messages; overlap only on a moved start or end; a no-op edit writes nothing; `schedule_version` only on a moved start; a lost response is answered by the stale `CONFLICT` with the saved visit.

  Backlog:
  - AP-03 `Status` → `In Review`.
  - Add `AP-03-APP,Appointment edit screen and diary-only message on the phone data layer,Task,AP,High,Proposed,AP-03 LOCAL-01,docs/spec/epics/AP.md`.

  Design doc status: `approved 10 Dec 2026`.

- [ ] **Step 3: Full verification**

  Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` (from the repo root; e2e needs the local Postgres from `compose.yaml`).
  Expected: every command exits 0. If e2e cannot run (Postgres down), say so explicitly rather than claiming it passed.

- [ ] **Step 4: Spec check**

  Run `/spec-check AP-03` (or dispatch the `spec-reviewer` agent on the branch diff) and fix what it confirms.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/AGENTS.md docs/decisions.md docs/backlog.csv docs/superpowers/specs/2026-12-10-ap-03-edit-appointment-design.md
  git commit -m "AP-03: Document editing and rescheduling appointments"
  ```

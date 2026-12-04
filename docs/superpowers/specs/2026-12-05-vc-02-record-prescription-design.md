# VC-02 — Record a prescription and owner-entered schedule (phone data layer)

Date: 5 Dec 2026 · Status: approved 5 Dec 2026 · Ticket: VC-02 · Branch: `VC-02-record-prescription`
· Spec: `docs/spec/epics/VC.md` (VC-02), `docs/spec/00-overview.md` (shared requirements)

## Intent

Owners transcribe a prescription from their vet (medication, dose instructions, dates, optional
prescriber) and its schedule, so they can follow the vet's instructions. PawCare copies, never
calculates: no dose advice, no unit conversion, no schedule converted into something it isn't.
Only fixed daily times are a schedule PawCare understands; "As needed" and "Manual" (tapers,
alternate days) are recorded as such and never turned into daily doses.

VC-02 is the third record kind on MR-01's `care_records` parent and stores what later stories need:
`RM-02-RX` generates dose occurrences and dose reminders from the stored times, VC-03 logs doses and
stops a prescription, MR-03 shows it on the timeline. We deliver the on-phone data layer and its
contract; the screens (already built on demo data in `src/components/prescription-form.tsx` and
`src/app/prescriptions/`) move over in `VC-02-APP`.

## Goals

- Migration 0007: `prescriptions` and `prescription_times`, mirroring the PostgreSQL baseline.
- `prescriptions.create`, `prescriptions.get` and `prescriptions.listForPet`, scoped by owner.
- Daily times stored in the owner's zone, following it when the owner changes zone (D-ERD-1).
- Planned / Active / Ended derived on read from the dates, never stored.
- Field rules in `packages/core`, so the API can reuse them when it returns.

## Non-goals

- **Dose occurrences and dose reminders** (`RM-02-RX`, decided 5 Dec 2026: VC-02 only), including
  the `dose_occurrences` table, Android exact alarms and regenerating doses after a zone change
  (`RM-01-REGEN`'s dose part).
- **Correcting or voiding a prescription**, including changing its times or dates: the new linked
  task `VC-02-EDIT` (decided 5 Dec 2026), after `RM-02-RX`, because a schedule change must rebuild
  future doses and reminders. MR-04 covers medical events only.
- Logging doses and Stop (VC-03), Care Due (VC-04), the timeline (MR-03), attachments (MR-02).
- **The linked supply.** The inventory tables arrive in phase 4 (IN-01). The column is kept; its
  link and the same-owner check come with the inventory story.
- Pinning a prescription to a fixed zone (`follows_owner_zone = false`): nothing in the app asks
  for it yet. The column exists and the follow rule respects it.

## Anti-goals

- Any dose calculation, unit conversion or clinical check on the instructions.
- Turning an As needed or Manual schedule into daily doses, or inferring times from the
  instruction text ("twice daily" creates nothing).
- Storing Planned / Active / Ended.
- Creating dose rows or reminder schedules in VC-02 (they would be built twice).

## Approaches (decided 5 Dec 2026)

| Question | Chosen | Rejected |
| --- | --- | --- |
| Scope | VC-02 only; dose occurrences and reminders in `RM-02-RX` next (user) | VC-02 and `RM-02-RX` in one PR (about twice RM-02's size) |
| Edits | Out; linked task `VC-02-EDIT` after `RM-02-RX` (user) | Edits now, re-tested once doses exist |
| Build | The VC-01 pattern: core rules, migration, repository on the shared care-record steps (user accepted) | — |
| Daily times | Child table `prescription_times`, as in the ERD | A list in the prescription row (no longer uploads as a copy) |
| Reminder schedule rows | None now; RM-02's `reminder_schedules` already link to care records, so `RM-02-RX` plugs in | Creating them now |

## Design

### `packages/core` (`prescription-rules.ts`)

- `normalizeMedicationName`: 1–150 trimmed code points, `Enter a medication name of 1–150
  characters.`
- `normalizeDoseInstructions`: 1–2,000 trimmed code points (line breaks kept), `Enter the dose
  instructions from your vet (up to 2,000 characters).`
- `normalizePrescriberName`: optional, blank → `null`, up to 150, `Enter a prescriber of up to 150
  characters.`
- `checkStartDate(value)`: a real date from 1900 (`checkDate`); past and future both allowed (a
  treatment under way, or one that starts next week).
- `checkEndDate(value, startsOn)`: a real date, not before `startsOn` (equal allowed: a one-day
  prescription), `The end date can't be before the start date.`
- `SCHEDULE_MODES = ['FIXED_DAILY', 'AS_NEEDED', 'MANUAL']`, `MAX_DAILY_TIMES = 24`.
- `checkDailyTimes(mode, times)`: returns the times sorted, or one error:
  - each `HH:MM` 00:00–23:59 (the same pattern as RM-01's `checkDeliveryTime`), else `Enter a time
    between 00:00 and 23:59.`;
  - FIXED_DAILY with none: `Add at least one dose time for a daily schedule.`;
  - a repeated time: `Each dose time can be used once.`;
  - more than 24: `Add up to 24 dose times.`;
  - AS_NEEDED or MANUAL with any times: `Only a daily schedule has dose times.`
- `prescriptionLifecycle({ startsOn, endsOn }, today)`: `'PLANNED'` when `startsOn > today`,
  `'ENDED'` when `endsOn < today` (the end date is inclusive), else `'ACTIVE'`. VC-03 adds Stopped.

### Migration `0007-prescriptions`

```sql
CREATE TABLE prescriptions (
  record_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  pet_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'PRESCRIPTION' CHECK (kind = 'PRESCRIPTION'),
  medication_name TEXT NOT NULL
    CHECK (length(trim(medication_name)) >= 1 AND length(medication_name) <= 150),
  dose_instructions TEXT NOT NULL
    CHECK (length(trim(dose_instructions)) >= 1 AND length(dose_instructions) <= 2000),
  prescriber_name TEXT CHECK (prescriber_name IS NULL
    OR (length(trim(prescriber_name)) >= 1 AND length(prescriber_name) <= 150)),
  starts_on TEXT NOT NULL CHECK (date(starts_on) IS starts_on),
  ends_on TEXT CHECK (ends_on IS NULL OR date(ends_on) IS ends_on),
  schedule_mode TEXT NOT NULL CHECK (schedule_mode IN ('FIXED_DAILY','AS_NEEDED','MANUAL')),
  time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  follows_owner_zone INTEGER NOT NULL DEFAULT 1 CHECK (follows_owner_zone IN (0, 1)),
  inventory_item_id TEXT,
  stopped_at TEXT,
  schedule_version INTEGER NOT NULL DEFAULT 1 CHECK (schedule_version >= 1),
  UNIQUE (owner_id, record_id),
  UNIQUE (owner_id, pet_id, record_id),
  CHECK (ends_on IS NULL OR starts_on <= ends_on),
  FOREIGN KEY (owner_id, pet_id, record_id, kind)
    REFERENCES care_records (owner_id, pet_id, id, kind)
);

CREATE TABLE prescription_times (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  prescription_id TEXT NOT NULL,
  local_time TEXT NOT NULL CHECK (time(local_time) IS local_time AND substr(local_time, 7) = '00'),
  UNIQUE (prescription_id, local_time),
  FOREIGN KEY (owner_id, prescription_id) REFERENCES prescriptions (owner_id, record_id)
);
```

- `local_time` is stored `HH:MM:SS` (PostgreSQL `time(0)`, as 0005 stores the delivery time); the
  contract uses `HH:MM`.
- `inventory_item_id` has no foreign key yet: SQLite rejects a foreign key to a missing table (found
  in RM-02). `stopped_at` stays empty until VC-03.
- `care_records.occurrence_date` is written equal to `starts_on` (the timeline sorts on the parent;
  ERD: a prescription's date is its start).
- `TableName` gains `'prescriptions'` and `'prescription_times'`. `change_log` needs no rebuild: a
  prescription is a `'care_record'`.

### Contract (`src/data/index.ts`)

```ts
type ScheduleMode = 'FIXED_DAILY' | 'AS_NEEDED' | 'MANUAL';
interface Prescription {
  id: string; petId: string; medicationName: string; doseInstructions: string;
  prescriberName: string | null; startsOn: string; endsOn: string | null;
  scheduleMode: ScheduleMode;
  dailyTimes: string[];            // 'HH:MM', ascending; empty unless FIXED_DAILY
  timeZone: string; followsOwnerZone: boolean;
  lifecycle: 'PLANNED' | 'ACTIVE' | 'ENDED';
  status: 'ACTIVE' | 'VOIDED'; provenance: 'OWNER_ENTERED';
  voidReason: string | null; voidedAt: string | null;
  version: number; createdAt: string; updatedAt: string;
}
interface CreatePrescriptionInput {
  petId: string; medicationName: string; doseInstructions: string; prescriberName?: string;
  startsOn: string; endsOn?: string; scheduleMode: ScheduleMode; dailyTimes?: string[];
  confirmBeforeBirth?: boolean;
}
```

- `prescriptions.create(input)`, in the VC-01 order: shape check → the owner's active pet (else
  `NOT_FOUND`, before any field rule) → field rules (one `VALIDATION_FAILED` with every field's
  error; time errors under `dailyTimes`) → the before-birth warning on `startsOn` (`CONFIRMATION_
  REQUIRED` unless `confirmBeforeBirth`) → one `db.write(['care_records', 'prescriptions',
  'prescription_times', 'change_log'])`: the parent, the prescription with `time_zone` = the
  owner's zone and `follows_owner_zone = 1`, one row per time, and one `change_log` row (`entity_type
  'care_record'`, action `prescription.created`, field names only: the fields given, `dailyTimes`
  when set).
- `prescriptions.get(id)`: owner-scoped, any status, archived pets included; `lifecycle` uses today
  in the prescription's `time_zone` at read time.
- `prescriptions.listForPet(petId, { limit?, cursor? })`: like `vaccines.listForPet` — ACTIVE only,
  `starts_on DESC, id DESC`, shared `paging.ts`, default 20 / max 100, cursor scoped to this owner,
  pet and kind `PRESCRIPTION`, generic cursor error otherwise. Times for a page are read in one
  query, not one per prescription.
- `PawCareData` gains `prescriptions`; `createPrescriptionRepository(db, deps, ownerId)`.
- No "similar entry" warning: two prescriptions of the same medicine at once are normal (two
  strengths, or a course restarted).

### Following the owner's zone (VC-02 criterion 2, D-ERD-1)

`owner.update`, when it changes `timeZone`, also updates in the same write every prescription of
that owner with `follows_owner_zone = 1` and a different `time_zone` (archived pets and every
lifecycle included; the stored times stay as entered): `time_zone` = the new zone,
`schedule_version + 1` (the ERD's "bump and regenerate"; `RM-02-RX` regenerates from it), and one
`change_log` row each (`entity_type 'care_record'`, action `prescription.zone_followed`, fields
`timeZone` and `scheduleVersion`). This is not an owner edit of the prescription, so the care
record's `version` doesn't change. `owner.update`'s write list gains `'prescriptions'`. The RM-01
preview already lists "medication following your zone" under what moves. Prescriptions with
`follows_owner_zone = 0` keep their zone.

### Docs

- `docs/backlog.csv`: VC-02 → In Progress (In Review at the PR); RM-01 and RM-02 → Done (merged;
  their subtasks stay open). Add `VC-02-APP` (Prescription screens on the phone data layer, depends
  VC-02 LOCAL-01) and `VC-02-EDIT` (Correct or void a prescription, depends VC-02 RM-02-RX).
- `docs/decisions.md`, 5 Dec 2026: VC-02 scope (no doses or reminders; `RM-02-RX` next), edits to
  `VC-02-EDIT`, the supply link deferred to the inventory story, the follow rule above.
- `apps/mobile/AGENTS.md`: a line for `prescriptions` in the data-layer section.

## Tests (written first)

- **Criterion 1:** create with every field and with only the required ones (one parent, one
  prescription, N times, one log row; no dose advice anywhere); medication 150 / 151, instructions
  2,000 / 2,001, prescriber 150 / 151 and blank → `null`; start in the past and in the future.
- **Criterion 2:** FIXED_DAILY with times stores them in the owner's zone, follows = true; returned
  sorted `HH:MM`; AS_NEEDED and MANUAL store no times and accept none; an owner zone change moves
  following prescriptions' `time_zone`, bumps `schedule_version`, logs `prescription.zone_followed`,
  and leaves the times, `version` and a non-following prescription alone; changing the zone to the
  same value moves nothing.
- **Criterion 3:** end before start blocked, equal allowed; blank instructions blocked; a duplicate
  time blocked; FIXED_DAILY without times blocked; 24 times allowed, 25 blocked; `24:00` and `9:00`
  blocked; several field errors returned together.
- Before-birth warning and `confirmBeforeBirth`; field errors before the warning.
- Lifecycle: Planned / Active / Ended around the start and end dates, including the end date itself
  (still Active) and a zone where "today" differs from UTC.
- Archived, unknown, malformed and other-owner pet → `NOT_FOUND`; `get` and `listForPet` isolation,
  ordering, paging and cursors.
- `change_log` rows hold field names only (no medication, instructions or prescriber text).
- A failure inside the write leaves no rows in any of the four tables.
- Migration 0007 constraints, including `25:00:00`, `09:00:30` and a duplicate `local_time`.
- `medical.*`, `vaccines.*` and `owner.*` tests still pass.

## Left to the builder

File split inside `src/data/prescriptions`; helper names; how `owner.update` calls the follow step
(for example an exported helper from the prescriptions module); the exact error copy within PF-02's
tone, keeping the meanings above.

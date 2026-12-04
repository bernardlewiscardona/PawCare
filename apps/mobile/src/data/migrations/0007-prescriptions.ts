import type { Migration } from './index';

// VC-02: the PRESCRIPTIONS subtype of care_records and its fixed daily times, mirroring the
// PostgreSQL baseline (apps/api/prisma/migrations/20261123132746_erd_schema), so the data uploads
// later as a copy. The parent's occurrence_date equals starts_on.
//
// - `time_zone` is the effective zone of the daily times; with `follows_owner_zone = 1` it moves
//   with the owner's zone (D-ERD-1), and each move bumps `schedule_version`.
// - `inventory_item_id` has no foreign key yet: SQLite rejects a foreign key to a missing table
//   (found in RM-02). The inventory story adds it with the same-owner check.
// - `stopped_at` stays empty until VC-03.
// - `local_time` is `HH:MM:SS` with whole minutes, like PostgreSQL `time(0)`.
// - Dates use `date(x) IS x` (see 0004).
export const migration0007: Migration = {
  version: 7,
  name: 'prescriptions',
  sql: `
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
`,
};

import type { Migration } from './index';

// RM-02-RX: the doses of fixed-daily prescriptions, mirroring DOSE_OCCURRENCES in the PostgreSQL
// baseline (including the partial unique index: one valid dose per prescription and instant), so
// the data uploads later as a copy. The reminder pass creates them 14 days ahead, future only;
// they write no change_log rows (derived from the prescription, whose changes are logged).
//
// `reminder_occurrences.dose_occurrence_id` (0006) keeps no foreign key: adding one needs a table
// rebuild. The engine only writes ids it has just read from this table for the same owner.
export const migration0008: Migration = {
  version: 8,
  name: 'dose-occurrences',
  sql: `
CREATE TABLE dose_occurrences (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  prescription_id TEXT NOT NULL,
  scheduled_at_utc TEXT NOT NULL,
  schedule_version INTEGER NOT NULL CHECK (schedule_version >= 1),
  invalidated_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (owner_id, id),
  UNIQUE (prescription_id, schedule_version, scheduled_at_utc),
  FOREIGN KEY (owner_id, prescription_id) REFERENCES prescriptions (owner_id, record_id)
);
CREATE UNIQUE INDEX dose_occurrences_one_valid_per_instant
  ON dose_occurrences (prescription_id, scheduled_at_utc) WHERE invalidated_at IS NULL;
CREATE INDEX dose_occurrences_owner_scheduled ON dose_occurrences (owner_id, scheduled_at_utc);
`,
};

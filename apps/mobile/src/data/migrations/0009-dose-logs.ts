// VC-03: the owner's log of a dose, mirroring DOSE_LOGS in the PostgreSQL baseline (the note
// limit of 500 is its `dose_logs_note_check`). One log per dose; a log is corrected, never removed.
//
// First instant CHECK on the phone: `acted_at`, `created_at` and `updated_at` must be
// `YYYY-MM-DDTHH:MM:SS.sssZ` and a real instant. Older tables aren't rebuilt for it.
// `prescriptions.stopped_at` (0007) would need the same CHECK, but that means rebuilding a table
// with dependants, so the repository checks it instead.
//
// change_log is rebuilt (as in 0003 and 0005) to accept the entity type 'dose_log'.
import type { Migration } from './index';

export const migration0009: Migration = {
  version: 9,
  name: 'dose-logs',
  sql: `
CREATE TABLE dose_logs (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  dose_occurrence_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('TAKEN','SKIPPED')),
  acted_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', acted_at) IS acted_at),
  actor_owner_id TEXT NOT NULL REFERENCES owners (id),
  note TEXT CHECK (note IS NULL OR (length(trim(note)) >= 1 AND length(note) <= 500)),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (owner_id, dose_occurrence_id),
  FOREIGN KEY (owner_id, dose_occurrence_id) REFERENCES dose_occurrences (owner_id, id)
);
CREATE INDEX dose_logs_actor_owner_id ON dose_logs (actor_owner_id);

CREATE TABLE change_log_v4 (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('owner','pet','care_record','reminder_preferences','dose_log')),
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  action TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  occurred_at TEXT NOT NULL
);
INSERT INTO change_log_v4 (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
  SELECT id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at
  FROM change_log;
DROP TABLE change_log;
ALTER TABLE change_log_v4 RENAME TO change_log;
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
`,
};

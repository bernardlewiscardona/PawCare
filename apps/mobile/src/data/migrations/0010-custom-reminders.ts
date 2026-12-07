// RM-03: the owner's own reminders, mirroring CUSTOM_REMINDERS in the PostgreSQL baseline
// (the title, zone, end-date and version CHECKs are its `custom_reminders_*_check`).
//
// `repeated_time` is phone-only: when a local time falls twice on its date (clocks go back), the
// owner's choice of 'EARLIER' or 'LATER'. The title is stored trimmed. `starts_at_local` is a
// wall-clock minute with no zone conversion; `time_zone` is the owner's zone when it was saved.
//
// There is no foreign key from `reminder_schedules.custom_reminder_id` to this table: adding one
// means rebuilding `reminder_schedules` (as 0008 explains), so the repository keeps it.
//
// change_log is rebuilt (as in 0009) to accept the entity type 'custom_reminder'.
import type { Migration } from './index';

export const migration0010: Migration = {
  version: 10,
  name: 'custom-reminders',
  sql: `
CREATE TABLE custom_reminders (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  pet_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 150),
  starts_at_local TEXT NOT NULL
    CHECK (strftime('%Y-%m-%dT%H:%M:00', starts_at_local) IS starts_at_local),
  time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  recurrence TEXT NOT NULL DEFAULT 'NONE' CHECK (recurrence IN ('NONE','DAILY')),
  ends_on TEXT CHECK (
    ends_on IS NULL
    OR (date(ends_on) IS ends_on AND recurrence = 'DAILY' AND ends_on >= date(starts_at_local))
  ),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  repeated_time TEXT CHECK (repeated_time IS NULL OR repeated_time IN ('EARLIER','LATER')),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (owner_id, id),
  FOREIGN KEY (owner_id, pet_id) REFERENCES pets (owner_id, id)
);
CREATE INDEX custom_reminders_owner_pet ON custom_reminders (owner_id, pet_id);

CREATE TABLE change_log_v5 (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('owner','pet','care_record','reminder_preferences','dose_log','custom_reminder')),
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  action TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  occurred_at TEXT NOT NULL
);
INSERT INTO change_log_v5 (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
  SELECT id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at
  FROM change_log;
DROP TABLE change_log;
ALTER TABLE change_log_v5 RENAME TO change_log;
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
`,
};

import type { Migration } from './index';

// RM-01: the owner's reminder preferences, mirroring REMINDER_PREFERENCES in the PostgreSQL
// baseline (one row per owner, uploaded with AUTH-01). `push_enabled` is the owner's choice for
// this phone; notifications are scheduled on the phone in release 1 (decision 3 Dec 2026), so
// there is no device-token table. The delivery time is stored as `HH:MM:SS` so it uploads
// unchanged into `time(0)`; only whole minutes are allowed.
//
// `zone_prompt` is a phone preference like `pet_selection`: the time zone the owner chose not to
// move reminders to while travelling. No version, no change_log row, not uploaded.
//
// change_log is rebuilt (as in 0003) to accept the entity type 'reminder_preferences'.
export const migration0005: Migration = {
  version: 5,
  name: 'reminder-preferences',
  sql: `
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

CREATE TABLE zone_prompt (
  owner_id TEXT PRIMARY KEY REFERENCES owners (id),
  declined_zone TEXT NOT NULL CHECK (length(declined_zone) BETWEEN 1 AND 64)
);

CREATE TABLE change_log_v3 (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('owner','pet','care_record','reminder_preferences')),
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  action TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  occurred_at TEXT NOT NULL
);
INSERT INTO change_log_v3 (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
  SELECT id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at
  FROM change_log;
DROP TABLE change_log;
ALTER TABLE change_log_v3 RENAME TO change_log;
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
`,
};

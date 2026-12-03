import type { Migration } from './index';

// RM-02: reminder schedules and occurrences, mirroring REMINDER_SCHEDULES and
// REMINDER_OCCURRENCES in the PostgreSQL baseline (hand-written CHECK section), so the data
// uploads later as a copy. Occurrences are the inbox; there is no notifications table.
//
// `custom_reminder_id`, `inventory_alert_id` and `dose_occurrence_id` point at tables that don't
// exist on the phone yet. The columns are kept so those stories need no table rebuild; their
// foreign keys are added with the stories that create the parent tables.
//
// `notification_handoffs` is a phone preference table like `pet_selection`: the occurrences the OS
// is known to have shown. No version, no change_log row, not uploaded.
export const migration0006: Migration = {
  version: 6,
  name: 'reminders',
  sql: `
CREATE TABLE reminder_schedules (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  care_record_id TEXT UNIQUE,
  care_record_kind TEXT CHECK (care_record_kind IN ('VACCINE','PRESCRIPTION','APPOINTMENT')),
  custom_reminder_id TEXT UNIQUE,
  inventory_alert_id TEXT UNIQUE,
  schedule_version INTEGER NOT NULL DEFAULT 1 CHECK (schedule_version >= 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  suppressed_by_archive INTEGER NOT NULL DEFAULT 0 CHECK (suppressed_by_archive IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (owner_id, id),
  CHECK ((care_record_id IS NOT NULL) + (custom_reminder_id IS NOT NULL)
    + (inventory_alert_id IS NOT NULL) = 1),
  CHECK ((care_record_id IS NULL) = (care_record_kind IS NULL)),
  FOREIGN KEY (owner_id, care_record_id, care_record_kind)
    REFERENCES care_records (owner_id, id, kind)
);

CREATE TABLE reminder_occurrences (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  schedule_id TEXT NOT NULL,
  schedule_version INTEGER NOT NULL CHECK (schedule_version >= 1),
  occurrence_key TEXT NOT NULL CHECK (length(occurrence_key) BETWEEN 1 AND 200),
  dose_occurrence_id TEXT,
  trigger_at_utc TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING','AVAILABLE','CANCELED','SUPPRESSED')),
  available_at TEXT,
  read_at TEXT,
  dismissed_at TEXT,
  custom_done_at TEXT,
  snoozed_from_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (schedule_id, schedule_version, occurrence_key),
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, snoozed_from_id),
  CHECK (state <> 'AVAILABLE' OR available_at IS NOT NULL),
  CHECK (snoozed_from_id <> id),
  FOREIGN KEY (owner_id, schedule_id) REFERENCES reminder_schedules (owner_id, id),
  FOREIGN KEY (owner_id, snoozed_from_id) REFERENCES reminder_occurrences (owner_id, id)
);
CREATE INDEX reminder_occurrences_state_trigger
  ON reminder_occurrences (owner_id, state, trigger_at_utc);
CREATE INDEX reminder_occurrences_trigger
  ON reminder_occurrences (owner_id, trigger_at_utc, id);

CREATE TABLE notification_handoffs (
  occurrence_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  handed_at TEXT NOT NULL,
  FOREIGN KEY (owner_id, occurrence_id) REFERENCES reminder_occurrences (owner_id, id)
);
`,
};

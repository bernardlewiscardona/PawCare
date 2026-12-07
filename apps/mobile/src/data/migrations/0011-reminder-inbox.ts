// RM-04: the reminder inbox. change_log is rebuilt (as in 0010) to accept the entity type
// 'reminder_occurrence', and the inbox list gets an index matching its filter and order.
import type { Migration } from './index';

export const migration0011: Migration = {
  version: 11,
  name: 'reminder-inbox',
  sql: `
CREATE TABLE change_log_v6 (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('owner','pet','care_record','reminder_preferences','dose_log','custom_reminder','reminder_occurrence')),
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  action TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  occurred_at TEXT NOT NULL
);
INSERT INTO change_log_v6 (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
  SELECT id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at
  FROM change_log;
DROP TABLE change_log;
ALTER TABLE change_log_v6 RENAME TO change_log;
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE INDEX reminder_occurrences_inbox ON reminder_occurrences (owner_id, state, available_at, id);
`,
};

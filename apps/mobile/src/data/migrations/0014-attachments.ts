import type { Migration } from './index';

// MR-02: files attached to medical, vaccine and prescription records. Mirrors the parked server's
// file_assets and attachments (object_key is storage_key here: a path relative to the app's
// document folder). The attachments row is written with its file_assets row when the file is
// first taken in (erd-review item 5), so a file being added, failed or rejected already belongs to
// its record and counts toward the limit of five.
//
// Phone-only, and only for REJECTED rows (their bytes are never kept and they never upload):
// mime_type is NULL when the bytes are none of the three types, and size_bytes may be 0 or above
// 10 MB when the file was rejected for its size. mime_type is also NULL until the bytes are
// checked, so any state but CLEAN allows it. reject_reason is phone-only.
//
// change_log is rebuilt (as in 0011) to accept 'file_asset' and 'attachment'. Account deletion
// (FN-02) must delete attachments before file_assets, and file_assets before owners.
export const migration0014: Migration = {
  version: 14,
  name: 'attachments',
  sql: `
CREATE TABLE file_assets (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  storage_key TEXT NOT NULL UNIQUE CHECK (length(storage_key) BETWEEN 1 AND 512),
  original_name TEXT NOT NULL
    CHECK (length(trim(original_name)) >= 1 AND length(original_name) <= 255),
  mime_type TEXT CHECK (mime_type IS NULL
    OR mime_type IN ('image/jpeg','image/png','application/pdf')),
  size_bytes INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('ATTACHMENT','PET_PHOTO','OWNER_AVATAR')),
  scan_status TEXT NOT NULL DEFAULT 'PENDING_UPLOAD'
    CHECK (scan_status IN ('PENDING_UPLOAD','SCANNING','CLEAN','REJECTED','FAILED')),
  reject_reason TEXT CHECK (reject_reason IS NULL OR reject_reason IN ('TYPE','SIZE','DAMAGED')),
  removed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (owner_id, id),
  CHECK (scan_status <> 'CLEAN' OR mime_type IS NOT NULL),
  CHECK ((scan_status = 'REJECTED') = (reject_reason IS NOT NULL)),
  CHECK (size_bytes BETWEEN 1 AND 10485760
    OR (scan_status = 'REJECTED' AND reject_reason = 'SIZE' AND size_bytes >= 0)),
  CHECK (purpose = 'ATTACHMENT' OR mime_type IS NULL OR mime_type IN ('image/jpeg','image/png'))
);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  record_id TEXT NOT NULL,
  record_kind TEXT NOT NULL CHECK (record_kind IN ('MEDICAL','VACCINE','PRESCRIPTION')),
  file_asset_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (owner_id, file_asset_id),
  FOREIGN KEY (owner_id, record_id, record_kind) REFERENCES care_records (owner_id, id, kind),
  FOREIGN KEY (owner_id, file_asset_id) REFERENCES file_assets (owner_id, id)
);
CREATE INDEX attachments_owner_record ON attachments (owner_id, record_id);
CREATE TABLE change_log_v7 (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('owner','pet','care_record','reminder_preferences','dose_log','custom_reminder','reminder_occurrence','file_asset','attachment')),
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  action TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  occurred_at TEXT NOT NULL
);
INSERT INTO change_log_v7 (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
  SELECT id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at
  FROM change_log;
DROP TABLE change_log;
ALTER TABLE change_log_v7 RENAME TO change_log;
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
`,
};

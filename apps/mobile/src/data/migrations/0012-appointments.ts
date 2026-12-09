// AP-01: the APPOINTMENTS subtype of care_records, mirroring the PostgreSQL baseline
// (apps/api/prisma/migrations/20261123132746_erd_schema, `appointments_*_check`) with the SQLite
// conversions in CLAUDE.md. Instants are ISO-8601 UTC with milliseconds; `time_zone` is the zone
// the owner entered for the visit, not the owner's zone.
//
// The duration CHECK compares strings: both columns hold the same fixed format, so string order
// is time order. `schedule_version` waits for RM-02-AP. change_log needs no rebuild: appointments
// log as 'care_record'.
import type { Migration } from './index';

export const migration0012: Migration = {
  version: 12,
  name: 'appointments',
  sql: `
CREATE TABLE appointments (
  record_id TEXT PRIMARY KEY CHECK (length(record_id) = 36),
  owner_id TEXT NOT NULL,
  pet_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'APPOINTMENT' CHECK (kind = 'APPOINTMENT'),
  title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 150),
  provider_name TEXT NOT NULL
    CHECK (length(trim(provider_name)) >= 1 AND length(provider_name) <= 150),
  provider_contact TEXT
    CHECK (provider_contact IS NULL OR length(provider_contact) BETWEEN 1 AND 200),
  location TEXT CHECK (location IS NULL OR length(location) BETWEEN 1 AND 500),
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  starts_at_utc TEXT NOT NULL
    CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', starts_at_utc) IS starts_at_utc),
  ends_at_utc TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', ends_at_utc) IS ends_at_utc),
  time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  status TEXT NOT NULL DEFAULT 'PLANNED'
    CHECK (status IN ('PLANNED','COMPLETED','CANCELED','MISSED')),
  cancel_reason TEXT,
  outcome_recorded_at TEXT CHECK (outcome_recorded_at IS NULL
    OR strftime('%Y-%m-%dT%H:%M:%fZ', outcome_recorded_at) IS outcome_recorded_at),
  outcome_actor_id TEXT REFERENCES owners (id),
  schedule_version INTEGER NOT NULL DEFAULT 1 CHECK (schedule_version >= 1),
  UNIQUE (owner_id, pet_id, record_id, kind),
  UNIQUE (owner_id, pet_id, record_id),
  FOREIGN KEY (owner_id, pet_id, record_id, kind)
    REFERENCES care_records (owner_id, pet_id, id, kind),
  CHECK (ends_at_utc >= strftime('%Y-%m-%dT%H:%M:%fZ', starts_at_utc, '+1 minutes')
    AND ends_at_utc <= strftime('%Y-%m-%dT%H:%M:%fZ', starts_at_utc, '+480 minutes')),
  CHECK ((status IN ('COMPLETED','MISSED')
      AND outcome_recorded_at IS NOT NULL AND outcome_actor_id IS NOT NULL)
    OR (status IN ('PLANNED','CANCELED')
      AND outcome_recorded_at IS NULL AND outcome_actor_id IS NULL)),
  CHECK (cancel_reason IS NULL OR (status = 'CANCELED'
    AND length(trim(cancel_reason)) >= 1 AND length(cancel_reason) <= 500))
);
CREATE INDEX appointments_owner_start ON appointments (owner_id, starts_at_utc, record_id);
CREATE INDEX appointments_owner_pet_status_start
  ON appointments (owner_id, pet_id, status, starts_at_utc);
`,
};

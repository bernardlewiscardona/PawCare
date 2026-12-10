import type { Migration } from './index';

// AP-05: a medical event can be linked to the Completed visit it records notes from
// (`medical.create({ appointmentId })`). SQLite can't add a multi-column foreign key to an existing
// table, so medical_events is rebuilt with 0003's columns and checks plus `appointment_id`.
// Nothing references medical_events, so it can be dropped and renamed inside the migration's
// transaction with foreign keys on.
//
// The foreign key keeps a link inside the same owner and pet (erd-review item 12). The triggers
// back the repository: a link must name a Completed visit, and it never changes once set.
// Completed visits are read-only, so a linked visit stays Completed.
//
// medical_events is now the first table that references appointments: a later migration that
// rebuilds appointments must keep linked rows valid, and account deletion (FN-02) must delete
// medical events before appointments.
export const migration0013: Migration = {
  version: 13,
  name: 'medical-event-appointment',
  sql: `
CREATE TABLE medical_events_v2 (
  record_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  pet_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'MEDICAL' CHECK (kind = 'MEDICAL'),
  event_type TEXT NOT NULL
    CHECK (event_type IN ('VISIT','DIAGNOSIS','PROCEDURE','ALLERGY','GENERAL_NOTE')),
  title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 150),
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 5000),
  provider_name TEXT CHECK (provider_name IS NULL
    OR (length(trim(provider_name)) >= 1 AND length(provider_name) <= 150)),
  appointment_id TEXT,
  FOREIGN KEY (owner_id, pet_id, record_id, kind)
    REFERENCES care_records (owner_id, pet_id, id, kind),
  FOREIGN KEY (owner_id, pet_id, appointment_id)
    REFERENCES appointments (owner_id, pet_id, record_id)
);
INSERT INTO medical_events_v2
  (record_id, owner_id, pet_id, kind, event_type, title, notes, provider_name)
  SELECT record_id, owner_id, pet_id, kind, event_type, title, notes, provider_name
  FROM medical_events;
DROP TABLE medical_events;
ALTER TABLE medical_events_v2 RENAME TO medical_events;
CREATE INDEX medical_events_owner_appointment
  ON medical_events (owner_id, pet_id, appointment_id);
CREATE TRIGGER medical_events_link_completed BEFORE INSERT ON medical_events
WHEN NEW.appointment_id IS NOT NULL
  AND (SELECT status FROM appointments
       WHERE owner_id = NEW.owner_id AND record_id = NEW.appointment_id) IS NOT 'COMPLETED'
BEGIN SELECT RAISE(ABORT, 'A medical event can only link to a completed visit'); END;
CREATE TRIGGER medical_events_link_fixed BEFORE UPDATE OF appointment_id ON medical_events
WHEN OLD.appointment_id IS NOT NEW.appointment_id
BEGIN SELECT RAISE(ABORT, 'A medical event''s visit link can''t change'); END;
`,
};

import type { Migration } from './index';

// IN-01: household supplies and their stock ledger, mirroring the parked server's inventory_items,
// inventory_pets, stock_batches, stock_transactions and stock_entries (inventory_alerts is IN-04's:
// 0017).
//
// Quantities are INTEGER thousandths of the item's unit (`*_milli`), the phone's form of the
// server's Decimal(12, 3): the upload divides by 1,000. 999,999,999,999 is that column's limit.
// The tables aren't STRICT, so a `typeof` CHECK keeps a REAL or TEXT value out of the ledger.
// Whole quantities for discrete units (PIECE, TABLET, CAPSULE, SACHET) are checked by a trigger,
// since the unit lives on the item.
//
// `low_stock_threshold_milli` and `expiry_lead_days` are IN-04's settings (see 0017).
//
// The server checks a batch's remaining quantity against its ledger at commit (a deferred
// trigger). SQLite has no deferred triggers, so here each new entry adds itself to its batch, and
// any other change to `remaining_milli` must equal the ledger sum. A new batch starts at 0.
//
// `request_key` is NOT NULL and unique per owner, as on the server; the phone has no client request
// IDs (a local write commits or throws), so it stores the transaction's own ID.
//
// `prescriptions.inventory_item_id` (0007) has no foreign key, and adding one means rebuilding
// `prescriptions`; triggers give it the same-owner check instead.
//
// change_log is rebuilt (as in 0014) to accept 'inventory_item' and 'stock_transaction'.
// Account deletion (FN-02) must delete inventory_alerts (0017), stock_entries, stock_transactions,
// stock_batches, inventory_pets, then inventory_items (clearing prescriptions.inventory_item_id
// first), and must drop or bypass the ledger's append-only triggers to do so.
export const migration0015: Migration = {
  version: 15,
  name: 'inventory',
  sql: `
CREATE TABLE inventory_items (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  name TEXT NOT NULL CHECK (length(trim(name)) >= 1 AND length(name) <= 150),
  category TEXT NOT NULL CHECK (category IN ('FOOD','MEDICATION','SUPPLEMENT','SUPPLY')),
  unit TEXT NOT NULL
    CHECK (unit IN ('PIECE','TABLET','CAPSULE','SACHET','GRAM','MILLILITER')),
  low_stock_threshold_milli INTEGER CHECK (low_stock_threshold_milli IS NULL
    OR (typeof(low_stock_threshold_milli) = 'integer'
      AND low_stock_threshold_milli BETWEEN 0 AND 999999999999
      AND (unit NOT IN ('PIECE','TABLET','CAPSULE','SACHET')
        OR low_stock_threshold_milli % 1000 = 0))),
  expiry_lead_days INTEGER NOT NULL DEFAULT 7 CHECK (expiry_lead_days IN (7, 30)),
  archived_at TEXT CHECK (archived_at IS NULL
    OR strftime('%Y-%m-%dT%H:%M:%fZ', archived_at) IS archived_at),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (owner_id, id)
);
CREATE INDEX inventory_items_owner_name ON inventory_items (owner_id, name COLLATE NOCASE, id);

CREATE TABLE inventory_pets (
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  pet_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  PRIMARY KEY (item_id, pet_id),
  FOREIGN KEY (owner_id, item_id) REFERENCES inventory_items (owner_id, id),
  FOREIGN KEY (owner_id, pet_id) REFERENCES pets (owner_id, id)
);
CREATE INDEX inventory_pets_owner_pet ON inventory_pets (owner_id, pet_id);

CREATE TABLE stock_batches (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  batch_label TEXT CHECK (batch_label IS NULL OR length(batch_label) BETWEEN 1 AND 100),
  expires_on TEXT CHECK (expires_on IS NULL OR date(expires_on) IS expires_on),
  remaining_milli INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(remaining_milli) = 'integer' AND remaining_milli BETWEEN 0 AND 999999999999),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  UNIQUE (owner_id, item_id, id),
  FOREIGN KEY (owner_id, item_id) REFERENCES inventory_items (owner_id, id)
);
CREATE INDEX stock_batches_item_expiry ON stock_batches (item_id, expires_on);

CREATE TABLE stock_transactions (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  type TEXT NOT NULL
    CHECK (type IN ('OPENING','RESTOCK','USE','DISPOSE','ADJUST','REVERSE')),
  reason TEXT,
  pet_id TEXT,
  prescription_id TEXT,
  reverses_transaction_id TEXT UNIQUE,
  request_key TEXT NOT NULL CHECK (length(request_key) BETWEEN 1 AND 100),
  recorded_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', recorded_at) IS recorded_at),
  UNIQUE (owner_id, request_key),
  UNIQUE (owner_id, item_id, id),
  UNIQUE (owner_id, item_id, id, type),
  CHECK ((type NOT IN ('DISPOSE','ADJUST') OR reason IS NOT NULL)
    AND (reason IS NULL OR (length(trim(reason)) >= 1 AND length(reason) <= 500))),
  CHECK ((type = 'REVERSE' AND reverses_transaction_id IS NOT NULL AND reverses_transaction_id <> id)
    OR (type <> 'REVERSE' AND reverses_transaction_id IS NULL)),
  FOREIGN KEY (owner_id, item_id) REFERENCES inventory_items (owner_id, id),
  FOREIGN KEY (owner_id, pet_id) REFERENCES pets (owner_id, id),
  FOREIGN KEY (owner_id, prescription_id) REFERENCES prescriptions (owner_id, record_id),
  FOREIGN KEY (owner_id, item_id, reverses_transaction_id)
    REFERENCES stock_transactions (owner_id, item_id, id)
);
CREATE INDEX stock_transactions_item_recorded ON stock_transactions (item_id, recorded_at);
CREATE INDEX stock_transactions_owner_pet ON stock_transactions (owner_id, pet_id);
CREATE INDEX stock_transactions_owner_prescription
  ON stock_transactions (owner_id, prescription_id);

CREATE TABLE stock_entries (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  transaction_type TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  signed_quantity_milli INTEGER NOT NULL
    CHECK (typeof(signed_quantity_milli) = 'integer' AND abs(signed_quantity_milli) <= 999999999999),
  CHECK (CASE transaction_type
    WHEN 'OPENING' THEN signed_quantity_milli >= 0
    WHEN 'RESTOCK' THEN signed_quantity_milli > 0
    WHEN 'USE' THEN signed_quantity_milli < 0
    WHEN 'DISPOSE' THEN signed_quantity_milli < 0
    ELSE signed_quantity_milli <> 0
  END),
  UNIQUE (transaction_id, batch_id),
  FOREIGN KEY (owner_id, item_id, transaction_id, transaction_type)
    REFERENCES stock_transactions (owner_id, item_id, id, type),
  FOREIGN KEY (owner_id, item_id, batch_id) REFERENCES stock_batches (owner_id, item_id, id)
);
CREATE INDEX stock_entries_batch ON stock_entries (batch_id);

CREATE TRIGGER inventory_items_unit_fixed BEFORE UPDATE OF unit ON inventory_items
WHEN NEW.unit IS NOT OLD.unit
BEGIN SELECT RAISE(ABORT, 'inventory item unit is fixed; create a new item instead'); END;

CREATE TRIGGER stock_transactions_no_update BEFORE UPDATE ON stock_transactions
BEGIN SELECT RAISE(ABORT, 'stock ledger is immutable'); END;
CREATE TRIGGER stock_transactions_no_delete BEFORE DELETE ON stock_transactions
BEGIN SELECT RAISE(ABORT, 'stock ledger is immutable'); END;
CREATE TRIGGER stock_entries_no_update BEFORE UPDATE ON stock_entries
BEGIN SELECT RAISE(ABORT, 'stock ledger is immutable'); END;
CREATE TRIGGER stock_entries_no_delete BEFORE DELETE ON stock_entries
BEGIN SELECT RAISE(ABORT, 'stock ledger is immutable'); END;

CREATE TRIGGER stock_entries_whole BEFORE INSERT ON stock_entries
WHEN NEW.signed_quantity_milli % 1000 <> 0
  AND (SELECT unit FROM inventory_items WHERE id = NEW.item_id)
    IN ('PIECE','TABLET','CAPSULE','SACHET')
BEGIN SELECT RAISE(ABORT, 'this unit counts whole items'); END;

CREATE TRIGGER stock_batches_start_empty BEFORE INSERT ON stock_batches
WHEN NEW.remaining_milli <> 0
BEGIN SELECT RAISE(ABORT, 'a new batch starts at 0; add stock through the ledger'); END;

CREATE TRIGGER stock_entries_balance AFTER INSERT ON stock_entries
BEGIN
  UPDATE stock_batches
  SET remaining_milli = remaining_milli + NEW.signed_quantity_milli, updated_at = (
    SELECT recorded_at FROM stock_transactions WHERE id = NEW.transaction_id)
  WHERE id = NEW.batch_id;
END;

CREATE TRIGGER stock_batches_balance_matches_ledger BEFORE UPDATE OF remaining_milli ON stock_batches
WHEN NEW.remaining_milli IS NOT (
  SELECT COALESCE(sum(signed_quantity_milli), 0) FROM stock_entries WHERE batch_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'stock batch balance must match its ledger'); END;

CREATE TRIGGER prescriptions_inventory_item_insert BEFORE INSERT ON prescriptions
WHEN NEW.inventory_item_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM inventory_items WHERE owner_id = NEW.owner_id AND id = NEW.inventory_item_id)
BEGIN SELECT RAISE(ABORT, 'prescription inventory item must belong to the same owner'); END;
CREATE TRIGGER prescriptions_inventory_item_update
BEFORE UPDATE OF inventory_item_id, owner_id ON prescriptions
WHEN NEW.inventory_item_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM inventory_items WHERE owner_id = NEW.owner_id AND id = NEW.inventory_item_id)
BEGIN SELECT RAISE(ABORT, 'prescription inventory item must belong to the same owner'); END;

CREATE TABLE change_log_v8 (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('owner','pet','care_record','reminder_preferences','dose_log','custom_reminder','reminder_occurrence','file_asset','attachment','inventory_item','stock_transaction')),
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL,
  action TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields)),
  occurred_at TEXT NOT NULL
);
INSERT INTO change_log_v8 (id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at)
  SELECT id, owner_id, entity_type, entity_id, entity_version, action, fields, occurred_at
  FROM change_log;
DROP TABLE change_log;
ALTER TABLE change_log_v8 RENAME TO change_log;
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
`,
};

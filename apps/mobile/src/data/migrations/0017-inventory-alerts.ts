import type { Migration } from './index';

// IN-04: stored low-stock and expiry alert episodes, mirroring the parked server's
// inventory_alerts (apps/api/prisma/migrations/20261123132746_erd_schema: same columns, CHECKs
// and index names).
//
// One LOW_STOCK row per low-stock episode of a supply (`batch_id` NULL, `episode_number` counting
// up, at most one open), and at most one EXPIRING and one EXPIRED row per batch (`episode_number`
// 1). `refreshInventoryAlerts` (src/data/inventory/alerts.ts) opens and resolves them inside every
// inventory write and the reminder pass.
//
// Alerts write no change_log rows: they derive from logged ledger changes and the date, as
// reminder occurrences do.
//
// `reminder_schedules.inventory_alert_id` (0006) gets no foreign key here; adding one means
// rebuilding that table, so RM-02-IN's repository checks it instead.
//
// Account deletion (FN-02) must delete inventory_alerts before stock_batches and inventory_items.
export const migration0017: Migration = {
  version: 17,
  name: 'inventory-alerts',
  sql: `
CREATE TABLE inventory_alerts (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  item_id TEXT NOT NULL,
  batch_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('LOW_STOCK','EXPIRING','EXPIRED')),
  episode_number INTEGER NOT NULL CHECK (episode_number >= 1),
  opened_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', opened_at) IS opened_at),
  resolved_at TEXT CHECK (resolved_at IS NULL
    OR strftime('%Y-%m-%dT%H:%M:%fZ', resolved_at) IS resolved_at),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  UNIQUE (owner_id, id),
  CHECK ((type = 'LOW_STOCK') = (batch_id IS NULL)),
  FOREIGN KEY (owner_id, item_id) REFERENCES inventory_items (owner_id, id),
  FOREIGN KEY (owner_id, item_id, batch_id) REFERENCES stock_batches (owner_id, item_id, id)
);
CREATE UNIQUE INDEX inventory_alerts_batch_id_type_key ON inventory_alerts (batch_id, type);
CREATE UNIQUE INDEX inventory_alerts_one_open_low_stock_key ON inventory_alerts (item_id)
  WHERE type = 'LOW_STOCK' AND resolved_at IS NULL;
CREATE UNIQUE INDEX inventory_alerts_low_stock_episode_key
  ON inventory_alerts (item_id, episode_number) WHERE type = 'LOW_STOCK';
`,
};

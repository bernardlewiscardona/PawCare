import type { Migration } from './index';

// RM-02-IN: a stock alert's reminder schedule (`reminder_schedules.inventory_alert_id`, 0006)
// must belong to the alert's owner. 0006 left the column without a foreign key, and adding one
// means rebuilding that table, so these triggers check it instead, as 0015 does for
// `prescriptions.inventory_item_id`.
//
// Account deletion (FN-02) must delete notification_handoffs, reminder_occurrences and
// reminder_schedules before inventory_alerts.
export const migration0018: Migration = {
  version: 18,
  name: 'inventory-reminder-link',
  sql: `
CREATE TRIGGER reminder_schedules_inventory_alert_insert BEFORE INSERT ON reminder_schedules
WHEN NEW.inventory_alert_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM inventory_alerts WHERE owner_id = NEW.owner_id AND id = NEW.inventory_alert_id)
BEGIN SELECT RAISE(ABORT, 'reminder schedule inventory alert must belong to the same owner'); END;
CREATE TRIGGER reminder_schedules_inventory_alert_update
BEFORE UPDATE OF inventory_alert_id, owner_id ON reminder_schedules
WHEN NEW.inventory_alert_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM inventory_alerts WHERE owner_id = NEW.owner_id AND id = NEW.inventory_alert_id)
BEGIN SELECT RAISE(ABORT, 'reminder schedule inventory alert must belong to the same owner'); END;
`,
};

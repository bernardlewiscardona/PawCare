import { nextDeliveryAt } from '@pawcare/core';
import type { DesiredOccurrence, SourceAdapter } from './source';

/** A stock alert's reminder key: one reminder per alert (episode or batch alert). */
export const inventoryAlertKey = (alertId: string) => `inventory-alert:${alertId}`;

interface AlertRow {
  id: string;
  opened_at: string;
}

/**
 * RM-02-IN: one reminder per open stock alert (IN-04) of a supply that isn't archived, at the
 * first daily reminder time after the alert opened. That time doesn't drift from pass to pass, so
 * a changed delivery time or zone moves a pending reminder either way. When it has passed with no
 * reminder stored, the next delivery time from now. A household reminder: no pet.
 */
export const inventorySource: SourceAdapter = {
  kind: 'INVENTORY',

  async desired(c, { ownerId, zone, prefs, now }) {
    const rows = await c.all<AlertRow>(
      `SELECT a.id, a.opened_at
         FROM inventory_alerts a
         JOIN inventory_items i ON i.owner_id = a.owner_id AND i.id = a.item_id
        WHERE a.owner_id = ? AND a.resolved_at IS NULL AND i.archived_at IS NULL
        ORDER BY a.opened_at, a.id`,
      [ownerId],
    );
    const time = prefs.dateOnlyDeliveryTime;
    const late = nextDeliveryAt(time, zone, now).instant;

    return rows.map(
      (row): DesiredOccurrence => ({
        source: { kind: 'INVENTORY', id: row.id },
        occurrenceKey: inventoryAlertKey(row.id),
        plannedTrigger: nextDeliveryAt(time, zone, new Date(row.opened_at)).instant,
        lateTrigger: late,
      }),
    );
  },
};

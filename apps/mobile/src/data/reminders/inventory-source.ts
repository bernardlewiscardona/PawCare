import { nextDeliveryAt } from '@pawcare/core';
import type { DesiredOccurrence, SourceAdapter } from './source';

/** A stock alert's reminder key: one reminder per alert (episode or batch alert). */
export const inventoryAlertKey = (alertId: string) => `inventory-alert:${alertId}`;

/**
 * RM-02-IN: one reminder per open stock alert (IN-04) of a supply that isn't archived, at the next
 * daily reminder time. That is the first one after the alert opened, since the pass runs when it
 * opens; it changes only once it has passed (and the stored reminder fires), so a changed delivery
 * time or zone moves a pending reminder either way. Never a time in the past: the engine would
 * then keep a stored row made under the old settings as a late adjustment. A household reminder:
 * no pet.
 */
export const inventorySource: SourceAdapter = {
  kind: 'INVENTORY',

  async desired(c, { ownerId, zone, prefs, now }) {
    const rows = await c.all<{ id: string }>(
      `SELECT a.id
         FROM inventory_alerts a
         JOIN inventory_items i ON i.owner_id = a.owner_id AND i.id = a.item_id
        WHERE a.owner_id = ? AND a.resolved_at IS NULL AND i.archived_at IS NULL
        ORDER BY a.opened_at, a.id`,
      [ownerId],
    );
    const next = nextDeliveryAt(prefs.dateOnlyDeliveryTime, zone, now).instant;

    return rows.map(
      (row): DesiredOccurrence => ({
        source: { kind: 'INVENTORY', id: row.id },
        occurrenceKey: inventoryAlertKey(row.id),
        plannedTrigger: next,
        lateTrigger: next,
      }),
    );
  },
};

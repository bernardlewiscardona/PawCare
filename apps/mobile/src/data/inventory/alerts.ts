import { ownerToday } from '../care-records/care-record';
import type { DataDeps } from '../deps';
import type { SqlConnection } from '../sql';

/**
 * IN-04: opens and resolves the stored stock alerts (`inventory_alerts`) of one supply, or of
 * every supply of the owner when `itemId` is left out. Safe to run any number of times: it runs
 * inside every inventory write and at the start of the reminder pass, so date-driven changes are
 * caught too. Alerts write no change log (they follow from logged changes and the date).
 *
 * - Low stock: one episode open while the supply isn't archived, has a threshold and its usable
 *   quantity is at or below it; a new episode after one resolves.
 * - Expiring: once per batch with stock, from `expiry_lead_days` before its date through the date.
 * - Expired: once per batch with stock after its date.
 * A batch alert that resolved never reopens.
 */
export async function refreshInventoryAlerts(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  itemId?: string,
): Promise<void> {
  const today = await ownerToday(c, ownerId, deps);
  const now = deps.now().toISOString();
  const item = itemId ?? null;

  // Low stock, per supply.
  const supplies = await c.all<{ id: string; low: number; open_id: string | null; last: number }>(
    `SELECT i.id,
            (i.archived_at IS NULL AND i.low_stock_threshold_milli IS NOT NULL
              AND (SELECT COALESCE(sum(b.remaining_milli), 0) FROM stock_batches b
                   WHERE b.owner_id = i.owner_id AND b.item_id = i.id
                     AND (b.expires_on IS NULL OR b.expires_on >= ?))
                  <= i.low_stock_threshold_milli) AS low,
            (SELECT a.id FROM inventory_alerts a
             WHERE a.owner_id = i.owner_id AND a.item_id = i.id AND a.type = 'LOW_STOCK'
               AND a.resolved_at IS NULL) AS open_id,
            (SELECT COALESCE(max(a.episode_number), 0) FROM inventory_alerts a
             WHERE a.owner_id = i.owner_id AND a.item_id = i.id AND a.type = 'LOW_STOCK') AS last
     FROM inventory_items i
     WHERE i.owner_id = ? AND (? IS NULL OR i.id = ?)`,
    [today, ownerId, item, item],
  );
  for (const s of supplies) {
    if (s.low === 1 && s.open_id === null) {
      await c.run(
        `INSERT INTO inventory_alerts (id, owner_id, item_id, batch_id, type, episode_number,
           opened_at, created_at, updated_at) VALUES (?, ?, ?, NULL, 'LOW_STOCK', ?, ?, ?, ?)`,
        [deps.newId(), ownerId, s.id, s.last + 1, now, now, now],
      );
    } else if (s.low === 0 && s.open_id !== null) {
      await c.run(
        'UPDATE inventory_alerts SET resolved_at = ?, updated_at = ? WHERE owner_id = ? AND id = ?',
        [now, now, ownerId, s.open_id],
      );
    }
  }

  // Batch alerts that stopped being true: emptied, archived, or (expiring only) expired.
  await c.run(
    `UPDATE inventory_alerts SET resolved_at = ?, updated_at = ?
     WHERE owner_id = ? AND (? IS NULL OR item_id = ?) AND resolved_at IS NULL
       AND type IN ('EXPIRING', 'EXPIRED')
       AND EXISTS (SELECT 1 FROM stock_batches b
                   JOIN inventory_items i ON i.owner_id = b.owner_id AND i.id = b.item_id
                   WHERE b.owner_id = inventory_alerts.owner_id AND b.id = inventory_alerts.batch_id
                     AND (b.remaining_milli = 0 OR i.archived_at IS NOT NULL
                       OR (inventory_alerts.type = 'EXPIRING' AND b.expires_on < ?)))`,
    [now, now, ownerId, item, item, today],
  );

  // New batch alerts, once per batch and type.
  const due = await c.all<{ item_id: string; batch_id: string; type: 'EXPIRING' | 'EXPIRED' }>(
    `SELECT b.item_id, b.id AS batch_id,
            CASE WHEN b.expires_on < ? THEN 'EXPIRED' ELSE 'EXPIRING' END AS type
     FROM stock_batches b
     JOIN inventory_items i ON i.owner_id = b.owner_id AND i.id = b.item_id
     WHERE b.owner_id = ? AND (? IS NULL OR b.item_id = ?)
       AND i.archived_at IS NULL AND b.remaining_milli > 0 AND b.expires_on IS NOT NULL
       AND (b.expires_on < ? OR date(b.expires_on, '-' || i.expiry_lead_days || ' days') <= ?)
       AND NOT EXISTS (SELECT 1 FROM inventory_alerts a
                       WHERE a.batch_id = b.id
                         AND a.type = CASE WHEN b.expires_on < ? THEN 'EXPIRED' ELSE 'EXPIRING' END)
     ORDER BY b.expires_on, b.created_at, b.id`,
    [today, ownerId, item, item, today, today, today],
  );
  for (const d of due) {
    await c.run(
      `INSERT INTO inventory_alerts (id, owner_id, item_id, batch_id, type, episode_number,
         opened_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [deps.newId(), ownerId, d.item_id, d.batch_id, d.type, now, now, now],
    );
  }
}

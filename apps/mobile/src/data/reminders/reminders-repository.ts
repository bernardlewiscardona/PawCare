import type { Database } from '../database';
import type { DataDeps } from '../deps';
import type { SqlConnection } from '../sql';
import type { ReconcileResult, SourceCheck } from '../types';
import { rootKey } from './keys';
import { reconcile } from './reconcile';
import type { SourceAdapter } from './source';
import { appointmentSource } from './appointment-source';
import { customSource } from './custom-source';
import { inventoryAlertKey, inventorySource } from './inventory-source';
import { prescriptionSource } from './prescription-source';
import { vaccineSource } from './vaccine-source';

/** Every source the app's reminder pass covers. */
export const DEFAULT_ADAPTERS: readonly SourceAdapter[] = [
  vaccineSource,
  prescriptionSource,
  customSource,
  appointmentSource,
  inventorySource,
];

export interface RemindersRepository {
  reconcile(): Promise<ReconcileResult>;
  /** Pending, current-version occurrences still to come, soonest first (limit clamped to 1-100). */
  upcoming(limit: number): Promise<{ occurrenceId: string; triggerAt: string }[]>;
  /** Remember which pending occurrences the OS has been given. Phone-only, no change_log. */
  recordHandoffs(occurrenceIds: readonly string[]): Promise<void>;
  /** Of these ids, this owner's occurrences that are AVAILABLE, or PENDING with a trigger that has passed. */
  dueOrDelivered(occurrenceIds: readonly string[]): Promise<string[]>;
  clearHandoffs(occurrenceIds: readonly string[]): Promise<void>;
  /** Re-check a reminder's source on open. Never says why it is unavailable. */
  checkSource(occurrenceId: string): Promise<SourceCheck>;
}

const CURRENT_VERSION =
  's.owner_id = o.owner_id AND s.id = o.schedule_id AND s.schedule_version = o.schedule_version';
const VACCINE_KEY = /^vaccine-due:([^:]+):(\d{4}-\d{2}-\d{2})$/;
const DOSE_KEY = /^dose:([0-9a-f-]{36})$/;
const APPOINTMENT_KEY = /^appointment:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2}T[\d:.]+Z)$/;
const CUSTOM_KEY = /^custom:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2})?$/;
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');

export function createRemindersRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
  adapters: readonly SourceAdapter[] = DEFAULT_ADAPTERS,
): RemindersRepository {
  return {
    reconcile: () =>
      db.write(
        [
          'reminder_schedules',
          'reminder_occurrences',
          'notification_handoffs',
          'dose_occurrences',
          'inventory_alerts',
        ],
        (c) => reconcile(c, deps, ownerId, adapters),
      ),

    upcoming: async (limit) => {
      const n = Math.min(100, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 1)));
      const now = deps.now().toISOString();
      const rows = await db.read((c) =>
        c.all<{ id: string; trigger_at_utc: string }>(
          `SELECT o.id AS id, o.trigger_at_utc AS trigger_at_utc
             FROM reminder_occurrences o
             JOIN reminder_schedules s ON ${CURRENT_VERSION}
            WHERE o.owner_id = ? AND o.state = 'PENDING' AND o.trigger_at_utc > ?
            ORDER BY o.trigger_at_utc, o.id
            LIMIT ?`,
          [ownerId, now, n],
        ),
      );
      return rows.map((r) => ({ occurrenceId: r.id, triggerAt: r.trigger_at_utc }));
    },

    recordHandoffs: async (ids) => {
      if (ids.length === 0) return;
      const at = deps.now().toISOString();
      // Skip ids that already have a handoff: no write means watchers are not notified every sync.
      const fresh = await db.read((c) =>
        c.all<{ id: string }>(
          `SELECT o.id AS id FROM reminder_occurrences o
            WHERE o.owner_id = ? AND o.state = 'PENDING' AND o.id IN (${marks(ids.length)})
              AND NOT EXISTS (SELECT 1 FROM notification_handoffs h
                               WHERE h.owner_id = o.owner_id AND h.occurrence_id = o.id)`,
          [ownerId, ...ids],
        ),
      );
      if (fresh.length === 0) return;
      await db.write(['notification_handoffs'], (c) =>
        c.run(
          `INSERT INTO notification_handoffs (occurrence_id, owner_id, handed_at)
           SELECT o.id, o.owner_id, ? FROM reminder_occurrences o
            WHERE o.owner_id = ? AND o.state = 'PENDING' AND o.id IN (${marks(fresh.length)})
           ON CONFLICT (occurrence_id) DO NOTHING`,
          [at, ownerId, ...fresh.map((r) => r.id)],
        ),
      );
    },

    dueOrDelivered: async (ids) => {
      if (ids.length === 0) return [];
      const now = deps.now().toISOString();
      const rows = await db.read((c) =>
        c.all<{ id: string }>(
          `SELECT o.id AS id FROM reminder_occurrences o
            WHERE o.owner_id = ? AND o.id IN (${marks(ids.length)})
              AND (o.state = 'AVAILABLE' OR (o.state = 'PENDING' AND o.trigger_at_utc <= ?))`,
          [ownerId, ...ids, now],
        ),
      );
      return rows.map((r) => r.id);
    },

    clearHandoffs: async (ids) => {
      if (ids.length === 0) return;
      await db.write(['notification_handoffs'], (c) =>
        c.run(
          `DELETE FROM notification_handoffs WHERE owner_id = ? AND occurrence_id IN (${marks(ids.length)})`,
          [ownerId, ...ids],
        ),
      );
    },

    checkSource: (occurrenceId) => db.read((c) => checkSourceIn(c, ownerId, occurrenceId)),
  };
}

/**
 * `checkSource` on an open connection, so a caller already inside a write (RM-04's `inbox.open`)
 * can run it without queueing another transaction. A snooze follow-up opens its root's source.
 */
export async function checkSourceIn(
  c: SqlConnection,
  ownerId: string,
  occurrenceId: string,
): Promise<SourceCheck> {
  const unavailable: SourceCheck = { available: false };
  const occ = await c.get<{ occurrence_key: string; source_id: string; kind: string }>(
    `SELECT o.occurrence_key AS occurrence_key,
            COALESCE(s.care_record_id, s.custom_reminder_id, s.inventory_alert_id) AS source_id,
            CASE WHEN s.custom_reminder_id IS NOT NULL THEN 'CUSTOM'
                 WHEN s.inventory_alert_id IS NOT NULL THEN 'INVENTORY'
                 ELSE s.care_record_kind END AS kind
       FROM reminder_occurrences o
       JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
      WHERE o.owner_id = ? AND o.id = ?
        -- A visit reminder leads to its visit whatever became of the row: one the OS showed is
        -- retired once the visit starts, and a tap after that still opens the Planned visit.
        AND (o.state IN ('PENDING', 'AVAILABLE') OR s.care_record_kind = 'APPOINTMENT')
        AND (s.care_record_kind IN ('VACCINE', 'PRESCRIPTION', 'APPOINTMENT')
             OR s.custom_reminder_id IS NOT NULL OR s.inventory_alert_id IS NOT NULL)`,
    [ownerId, occurrenceId],
  );
  if (!occ) return unavailable;
  const occurrenceKey = rootKey(occ.occurrence_key);

  if (occ.kind === 'CUSTOM') {
    const key = CUSTOM_KEY.exec(occurrenceKey);
    if (!key || key[1] !== occ.source_id) return unavailable;
    const row = await c.get<{
      pet_id: string;
      recurrence: string;
      start_date: string;
      ends_on: string | null;
    }>(
      `SELECT cr.pet_id AS pet_id, cr.recurrence AS recurrence,
              substr(cr.starts_at_local, 1, 10) AS start_date, cr.ends_on AS ends_on
         FROM custom_reminders cr
         JOIN reminder_schedules s ON s.owner_id = cr.owner_id AND s.custom_reminder_id = cr.id
         JOIN pets p ON p.owner_id = cr.owner_id AND p.id = cr.pet_id
        WHERE cr.owner_id = ? AND cr.id = ? AND cr.enabled = 1
          AND s.suppressed_by_archive = 0 AND p.archived_at IS NULL`,
      [ownerId, occ.source_id],
    );
    if (!row) return unavailable;
    // A daily key is a date within [start date, endsOn], whatever today's window is.
    const date = key[2]!;
    const daily = key[3] === undefined;
    if (daily !== (row.recurrence === 'DAILY')) return unavailable;
    if (daily && (date < row.start_date || (row.ends_on !== null && date > row.ends_on))) {
      return unavailable;
    }
    return {
      available: true,
      kind: 'CUSTOM',
      petId: row.pet_id,
      customReminderId: occ.source_id,
    };
  }

  if (occ.kind === 'INVENTORY') {
    // RM-02-IN: the supply, while it isn't archived. The alert may have resolved since: opening a
    // supply changes nothing.
    if (occurrenceKey !== inventoryAlertKey(occ.source_id)) return unavailable;
    const row = await c.get<{ item_id: string }>(
      `SELECT i.id AS item_id
         FROM inventory_alerts a
         JOIN inventory_items i ON i.owner_id = a.owner_id AND i.id = a.item_id
        WHERE a.owner_id = ? AND a.id = ? AND i.archived_at IS NULL`,
      [ownerId, occ.source_id],
    );
    return row ? { available: true, kind: 'INVENTORY', itemId: row.item_id } : unavailable;
  }

  if (occ.kind === 'APPOINTMENT') {
    // Any start this visit had: a reminder shown before a move (AP-03) still leads to the visit.
    const key = APPOINTMENT_KEY.exec(occurrenceKey);
    if (!key || key[1] !== occ.source_id) return unavailable;
    const row = await c.get<{ pet_id: string }>(
      `SELECT a.pet_id AS pet_id
         FROM appointments a
         JOIN pets p ON p.owner_id = a.owner_id AND p.id = a.pet_id
        WHERE a.owner_id = ? AND a.record_id = ? AND a.status = 'PLANNED'
          AND p.archived_at IS NULL`,
      [ownerId, occ.source_id],
    );
    return row
      ? { available: true, kind: 'APPOINTMENT', petId: row.pet_id, appointmentId: occ.source_id }
      : unavailable;
  }

  if (occ.kind === 'PRESCRIPTION') {
    const dose = DOSE_KEY.exec(occurrenceKey);
    if (!dose) return unavailable;
    const row = await c.get<{ pet_id: string; record_id: string; dose_id: string }>(
      `SELECT r.pet_id AS pet_id, r.id AS record_id, d.id AS dose_id
         FROM dose_occurrences d
         JOIN prescriptions p ON p.owner_id = d.owner_id AND p.record_id = d.prescription_id
         JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
         JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
        WHERE d.owner_id = ? AND d.id = ? AND d.prescription_id = ?
          AND d.invalidated_at IS NULL AND p.schedule_mode = 'FIXED_DAILY'
          AND r.status = 'ACTIVE' AND pet.archived_at IS NULL`,
      [ownerId, dose[1]!, occ.source_id],
    );
    return row
      ? {
          available: true,
          kind: 'PRESCRIPTION',
          petId: row.pet_id,
          recordId: row.record_id,
          doseOccurrenceId: row.dose_id,
        }
      : unavailable;
  }

  const match = VACCINE_KEY.exec(occurrenceKey);
  if (!match) return unavailable;
  const row = await c.get<{ pet_id: string; record_id: string }>(
    `SELECT d.pet_id AS pet_id, d.vaccination_id AS record_id
       FROM vaccine_due_items d
       JOIN care_records r ON r.owner_id = d.owner_id AND r.id = d.vaccination_id
       JOIN pets p ON p.owner_id = d.owner_id AND p.id = d.pet_id
      WHERE d.owner_id = ? AND d.id = ? AND d.due_on = ?
        AND d.vaccination_id = ?
        AND d.fulfilled_by_vaccination_id IS NULL
        AND r.status = 'ACTIVE' AND p.archived_at IS NULL`,
    [ownerId, match[1]!, match[2]!, occ.source_id],
  );
  return row
    ? { available: true, kind: 'VACCINE', petId: row.pet_id, recordId: row.record_id }
    : unavailable;
}

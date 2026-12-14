import { recordChange } from '../change-log';
import { readOwnedPetId } from '../care-records/care-record';
import type { Database, TableName } from '../database';
import type { DataDeps } from '../deps';
import { conflict, notFound } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import { followUpKey, rootKey } from '../reminders/keys';
import { refreshInventoryAlerts } from '../inventory/alerts';
import { isDelayed, reconcile, sourceContext } from '../reminders/reconcile';
import { DEFAULT_ADAPTERS, checkSourceIn } from '../reminders/reminders-repository';
import type { SourceAdapter } from '../reminders/source';
import type { SqlConnection } from '../sql';
import type { InboxItem, InboxOpenResult, InboxPage, SnoozeResult, SourceCheck } from '../types';

export interface InboxRepository {
  /**
   * Delivered reminders (`AVAILABLE`, not dismissed, pet not archived; a supply reminder while
   * the supply isn't archived), newest to reach the inbox first (`availableAt`, then ID). Done
   * items stay listed. `petId`: unknown, malformed or another owner's → `NOT_FOUND`; an archived
   * pet's items stay hidden; supply reminders (no pet, RM-02-IN) are left out. Sources are not
   * re-checked.
   */
  list(query?: { petId?: string; limit?: number; cursor?: string }): Promise<InboxPage>;
  /** The listed items with no `readAt`, by the same filter as `list`. */
  unreadCount(): Promise<number>;
  /**
   * Opens a reminder (an inbox tap or a notification tap) in one write: a pending row whose
   * trigger has passed is delivered first by the reminder pass, then a delivered item is marked
   * read once. `source` is `reminders.checkSource` for the row; opening never acts on it. Never
   * throws: an unknown, malformed or another owner's ID, an archived pet's item or an archived
   * supply's item answers `{ item: null, source: { available: false } }`. A dismissed item is
   * still returned.
   */
  open(id: string): Promise<InboxOpenResult>;
  /**
   * Schedules one follow-up 15 minutes from now (a new pending item keyed
   * `{rootKey}~snooze:{n}`) and marks the item read. Repeated taps return the same pending
   * follow-up. Unknown, malformed, another owner's, not delivered, or an archived pet's or
   * supply's → `NOT_FOUND`. `CONFLICT` (with the item) when its follow-up already fired or was
   * canceled, a custom item is done, the source no longer wants it (a supply item: its stock alert
   * has resolved, checked against today's date), or its next reminder is due first. A dismissed
   * item can be snoozed; the follow-up is not dismissed. Never changes care or stock.
   */
  snooze(id: string): Promise<SnoozeResult>;
  /**
   * Marks a delivered custom reminder done, with every delivered row of its snooze chain, and
   * cancels a pending follow-up. Vaccine, dose and visit items → `CONFLICT` (record care from its
   * own screen); supply items → `CONFLICT` with `INVENTORY_DONE_MESSAGE`. Already done → the item
   * unchanged. Unknown, malformed, another owner's, not delivered, or an archived pet's or
   * supply's → `NOT_FOUND`. Does not re-check the custom reminder; never changes care or stock.
   */
  markDone(id: string): Promise<InboxItem>;
  /**
   * Hides a delivered reminder of any kind from the inbox (and marks it read); the row is kept.
   * Already dismissed → no change. A pending follow-up is left alone. Same `NOT_FOUND` rules as
   * `markDone`. Never changes care or stock.
   */
  dismiss(id: string): Promise<void>;
}

/** RM-02-IN: a supply reminder is never marked done; stock changes only through the supply. */
export const INVENTORY_DONE_MESSAGE = 'Record a use or restock from the supply.';

/** RM-04-AP: a snooze would fire at or after the visit's start (or the visit has started). */
export const APPOINTMENT_SNOOZE_MESSAGE =
  "The visit starts before then, so this reminder can't be snoozed.";

/** A snooze is exactly 15 minutes. */
const SNOOZE_MS = 15 * 60 * 1000;

/** Writes that only touch the inbox's own flags. */
const INBOX_TABLES: readonly TableName[] = ['reminder_occurrences', 'change_log'];
/** A snooze may first bring a supply's stock alerts up to date (RM-02-IN). */
const SNOOZE_TABLES: readonly TableName[] = [...INBOX_TABLES, 'inventory_alerts'];
/** An `open` that first runs the reminder pass also declares the pass's tables. */
const PASS_TABLES: readonly TableName[] = [
  'reminder_schedules',
  'reminder_occurrences',
  'notification_handoffs',
  'dose_occurrences',
  'inventory_alerts',
  'change_log',
];

interface ItemRow {
  id: string;
  kind: InboxItem['kind'];
  pet_id: string | null;
  pet_name: string | null;
  title: string;
  alert_type: 'LOW_STOCK' | 'EXPIRING' | 'EXPIRED' | null;
  alert_item_id: string | null;
  alert_expires_on: string | null;
  trigger_at_utc: string;
  available_at: string;
  read_at: string | null;
  custom_done_at: string | null;
  snoozed_until: string | null;
  snoozed_from_id: string | null;
}

/**
 * The joins every inbox read shares: each source a schedule can point at, and the pet of a pet's
 * reminder. A stock alert's reminder (RM-02-IN) has no pet: `p` is NULL for it.
 */
const SOURCE_JOINS = `
  LEFT JOIN custom_reminders cr ON cr.owner_id = s.owner_id AND cr.id = s.custom_reminder_id
  LEFT JOIN care_records r ON r.owner_id = s.owner_id AND r.id = s.care_record_id
  LEFT JOIN vaccinations v
    ON s.care_record_kind = 'VACCINE' AND v.owner_id = s.owner_id AND v.record_id = s.care_record_id
  LEFT JOIN prescriptions rx
    ON s.care_record_kind = 'PRESCRIPTION' AND rx.owner_id = s.owner_id
   AND rx.record_id = s.care_record_id
  LEFT JOIN appointments ap
    ON s.care_record_kind = 'APPOINTMENT' AND ap.owner_id = s.owner_id
   AND ap.record_id = s.care_record_id
  LEFT JOIN inventory_alerts ia ON ia.owner_id = s.owner_id AND ia.id = s.inventory_alert_id
  LEFT JOIN inventory_items ii ON ii.owner_id = ia.owner_id AND ii.id = ia.item_id
  LEFT JOIN stock_batches sb ON sb.owner_id = ia.owner_id AND sb.id = ia.batch_id
  LEFT JOIN pets p ON p.owner_id = o.owner_id
   AND p.id = CASE WHEN s.custom_reminder_id IS NOT NULL THEN cr.pet_id ELSE r.pet_id END`;

/**
 * What the inbox shows: a supply's reminder while the supply isn't archived (a household item:
 * the pet doesn't matter), or a pet's reminder of a known kind while the pet isn't archived.
 */
const SHOWN = `
  CASE WHEN s.inventory_alert_id IS NOT NULL
       THEN ii.id IS NOT NULL AND ii.archived_at IS NULL
       ELSE p.id IS NOT NULL AND p.archived_at IS NULL
        AND (s.custom_reminder_id IS NOT NULL
          OR s.care_record_kind IN ('VACCINE', 'PRESCRIPTION', 'APPOINTMENT')) END`;

/** Delivered items the inbox shows. The title comes from the source the schedule points at. */
const FROM_DELIVERED = `
  FROM reminder_occurrences o
  JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
  ${SOURCE_JOINS}
  WHERE o.owner_id = ? AND o.state = 'AVAILABLE' AND ${SHOWN}`;

/** What the list and the unread count show: delivered and not dismissed. */
const FROM_VISIBLE = `${FROM_DELIVERED} AND o.dismissed_at IS NULL`;

/** `snoozed_until` is the item's pending follow-up (at most one, by the unique `snoozed_from_id`). */
const ITEM_COLUMNS = `
  SELECT o.id,
         CASE WHEN s.custom_reminder_id IS NOT NULL THEN 'CUSTOM'
              WHEN s.inventory_alert_id IS NOT NULL THEN 'INVENTORY'
              ELSE s.care_record_kind END AS kind,
         p.id AS pet_id, p.name AS pet_name,
         ia.type AS alert_type, ia.item_id AS alert_item_id, sb.expires_on AS alert_expires_on,
         CASE WHEN s.custom_reminder_id IS NOT NULL THEN cr.title
              WHEN s.inventory_alert_id IS NOT NULL THEN ii.name
              WHEN s.care_record_kind = 'VACCINE' THEN v.vaccine_name
              WHEN s.care_record_kind = 'APPOINTMENT' THEN ap.title
              ELSE rx.medication_name END AS title,
         o.trigger_at_utc, o.available_at, o.read_at, o.custom_done_at, o.snoozed_from_id,
         (SELECT f.trigger_at_utc FROM reminder_occurrences f
           WHERE f.owner_id = o.owner_id AND f.snoozed_from_id = o.id AND f.state = 'PENDING')
           AS snoozed_until`;

function toItem(row: ItemRow): InboxItem {
  return {
    id: row.id,
    kind: row.kind,
    petId: row.pet_id,
    petName: row.pet_name,
    title: row.title,
    triggerAt: row.trigger_at_utc,
    availableAt: row.available_at,
    delayed: isDelayed(row.trigger_at_utc, row.available_at),
    readAt: row.read_at,
    doneAt: row.kind === 'CUSTOM' ? row.custom_done_at : null,
    snoozedUntil: row.snoozed_until,
    snoozedFromId: row.snoozed_from_id,
    stockAlert:
      row.alert_type !== null && row.alert_item_id !== null
        ? { type: row.alert_type, itemId: row.alert_item_id, expiresOn: row.alert_expires_on }
        : null,
  };
}

/**
 * One item as the inbox shows it, or `undefined`. Unlike `list`, a dismissed item is still
 * returned: `open` answers a notification tap on it with the item.
 */
async function readOpenable(
  c: SqlConnection,
  ownerId: string,
  id: string,
): Promise<InboxItem | undefined> {
  const row = await c.get<ItemRow>(`${ITEM_COLUMNS} ${FROM_DELIVERED} AND o.id = ?`, [ownerId, id]);
  return row ? toItem(row) : undefined;
}

/** Sets `read_at` on a delivered item that has none, with its change_log row. */
async function markItemRead(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  id: string,
  now: string,
): Promise<void> {
  await c.run(
    `UPDATE reminder_occurrences SET read_at = ?, updated_at = ?
      WHERE owner_id = ? AND id = ? AND read_at IS NULL`,
    [now, now, ownerId, id],
  );
  await recordChange(c, deps, {
    ownerId,
    entityType: 'reminder_occurrence',
    entityId: id,
    entityVersion: 1,
    action: 'reminder_occurrence.read',
    fields: ['readAt'],
  });
}

/** What `snooze` needs beyond the item: its key, dose, schedule and source. */
interface SnoozeRow {
  schedule_id: string;
  occurrence_key: string;
  dose_occurrence_id: string | null;
  custom_done_at: string | null;
  schedule_version: number;
  enabled: 0 | 1;
  suppressed_by_archive: 0 | 1;
  source_id: string;
}

interface Probe {
  state: string;
  trigger_at_utc: string;
  read_at: string | null;
  /** 1 when the inbox doesn't show it (archived pet or supply), by the same rule as `list`. */
  hidden: number;
}

/** What `open` has to do for this row, read before choosing which tables its write declares. */
async function probe(c: SqlConnection, ownerId: string, id: string): Promise<Probe | undefined> {
  return c.get<Probe>(
    `SELECT o.state, o.trigger_at_utc, o.read_at, NOT (${SHOWN}) AS hidden
       FROM reminder_occurrences o
       JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
       ${SOURCE_JOINS}
      WHERE o.owner_id = ? AND o.id = ?`,
    [ownerId, id],
  );
}

export function createInboxRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
  adapters: readonly SourceAdapter[] = DEFAULT_ADAPTERS,
): InboxRepository {
  const unavailable = (): InboxOpenResult => ({ item: null, source: { available: false } });

  /** The item (if the inbox shows it) and its source, on an open connection. */
  const answer = async (c: SqlConnection, id: string): Promise<InboxOpenResult> => {
    const item = (await readOpenable(c, ownerId, id)) ?? null;
    const source: SourceCheck = await checkSourceIn(c, ownerId, id);
    return { item, source };
  };

  return {
    async list(query = {}) {
      const { limit, cursor } = parsePageQuery(query);
      return db.read(async (c) => {
        let petId: string | null = null;
        if (query.petId !== undefined) {
          const owned = await readOwnedPetId(c, ownerId, query.petId);
          if (owned === undefined) throw notFound();
          petId = owned;
        }
        let after: { available_at: string; id: string } | undefined;
        if (cursor !== undefined) {
          after = await c.get<{ available_at: string; id: string }>(
            `SELECT o.available_at, o.id ${FROM_VISIBLE}
               AND (? IS NULL OR p.id = ?) AND o.id = ?`,
            [ownerId, petId, petId, cursor],
          );
          if (!after) throw badCursor();
        }
        const rows = await c.all<ItemRow>(
          `${ITEM_COLUMNS} ${FROM_VISIBLE}
             AND (? IS NULL OR p.id = ?)
             AND (? IS NULL OR (o.available_at, o.id) < (?, ?))
           ORDER BY o.available_at DESC, o.id DESC
           LIMIT ?`,
          [
            ownerId,
            petId,
            petId,
            after?.id ?? null,
            after?.available_at ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);
        return {
          data: page.map(toItem),
          nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
        };
      });
    },

    async unreadCount() {
      const row = await db.read((c) =>
        c.get<{ n: number }>(`SELECT count(*) AS n ${FROM_VISIBLE} AND o.read_at IS NULL`, [
          ownerId,
        ]),
      );
      return row?.n ?? 0;
    },

    async open(id) {
      if (typeof id !== 'string' || !UUID.test(id)) return unavailable();
      const now = deps.now().toISOString();
      const found = await db.read((c) => probe(c, ownerId, id));
      if (!found) return unavailable();
      // A notification tapped before the pass ran: deliver (or suppress) it first.
      const runPass = found.state === 'PENDING' && found.trigger_at_utc <= now;
      const markRead = found.state === 'AVAILABLE' && found.read_at === null && found.hidden === 0;
      // Nothing to write: answer from a read, so watchers aren't woken for nothing.
      if (!runPass && !markRead) return db.read((c) => answer(c, id));

      try {
        return await db.write(runPass ? PASS_TABLES : INBOX_TABLES, async (c) => {
          if (runPass) await reconcile(c, deps, ownerId, adapters);
          // Re-read inside the write: the pass may have suppressed it; only a shown item is read.
          const item = await readOpenable(c, ownerId, id);
          if (item && item.readAt === null) await markItemRead(c, deps, ownerId, id, now);
          return answer(c, id);
        });
      } catch {
        // The write rolled back (a source failed in the pass, say): answer from the row as stored.
        return db.read((c) => answer(c, id));
      }
    },

    async snooze(id) {
      if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
      const nowDate = deps.now();
      const now = nowDate.toISOString();
      const triggerAt = new Date(nowDate.getTime() + SNOOZE_MS).toISOString();

      // One write: every refusal throws inside it, so a refused snooze commits nothing.
      return db.write(SNOOZE_TABLES, async (c) => {
        // 1. Only a delivered item the inbox shows (dismissed or not).
        const item = await readOpenable(c, ownerId, id);
        if (!item) throw notFound();

        // 2. At most one follow-up per item (the unique `snoozed_from_id`).
        const existing = await c.get<{ id: string; trigger_at_utc: string; state: string }>(
          `SELECT id, trigger_at_utc, state FROM reminder_occurrences
            WHERE owner_id = ? AND snoozed_from_id = ?`,
          [ownerId, id],
        );
        if (existing?.state === 'PENDING') {
          return { id: existing.id, triggerAt: existing.trigger_at_utc };
        }
        if (existing?.state === 'AVAILABLE') {
          throw conflict('This reminder was already snoozed. Snooze the newer one instead.', item);
        }
        if (existing) throw conflict("This reminder can't be snoozed again.", item);

        const row = (await c.get<SnoozeRow>(
          `SELECT o.schedule_id, o.occurrence_key, o.dose_occurrence_id, o.custom_done_at,
                  s.schedule_version, s.enabled, s.suppressed_by_archive,
                  COALESCE(s.custom_reminder_id, s.care_record_id, s.inventory_alert_id)
                    AS source_id
             FROM reminder_occurrences o
             JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
            WHERE o.owner_id = ? AND o.id = ?`,
          [ownerId, id],
        ))!;

        // 3.
        if (item.kind === 'CUSTOM' && row.custom_done_at !== null) {
          throw conflict('This reminder is already done.', item);
        }

        // 4a. A visit reminder never outlives the visit's start: say so in the visit's terms.
        if (item.kind === 'APPOINTMENT') {
          const visit = await c.get<{ starts_at_utc: string }>(
            `SELECT starts_at_utc FROM appointments
              WHERE owner_id = ? AND record_id = ? AND status = 'PLANNED'`,
            [ownerId, row.source_id],
          );
          if (visit && visit.starts_at_utc <= triggerAt) {
            throw conflict(APPOINTMENT_SNOOZE_MESSAGE, item);
          }
        }

        // 4. The source must still want the chain's root, as the reminder pass would see it. A
        // supply's alerts follow the date too, so bring them up to date first (RM-02-IN): just
        // after midnight an expiring alert may have stopped holding before any pass ran.
        if (item.stockAlert !== null) {
          await refreshInventoryAlerts(
            c,
            { ...deps, now: () => nowDate },
            ownerId,
            item.stockAlert.itemId,
          );
        }
        const root = rootKey(row.occurrence_key);
        const ctx = await sourceContext(c, ownerId, nowDate);
        const adapter = adapters.find((a) => a.kind === item.kind);
        const desired =
          ctx && adapter
            ? (await adapter.desired(c, ctx)).find(
                (d) =>
                  d.source.kind === item.kind &&
                  d.source.id === row.source_id &&
                  d.occurrenceKey === root,
              )
            : undefined;
        if (!desired || row.enabled === 0 || row.suppressed_by_archive === 1) {
          throw conflict('This reminder is no longer available.', item);
        }

        // 5. The pass would suppress a follow-up that fires once the next reminder is due.
        if (desired.expiresAt != null && desired.expiresAt <= triggerAt) {
          throw conflict(
            "The next reminder is due before then, so this one can't be snoozed.",
            item,
          );
        }

        const followUpId = deps.newId();
        await c.run(
          `INSERT INTO reminder_occurrences
             (id, owner_id, schedule_id, schedule_version, occurrence_key, dose_occurrence_id,
              trigger_at_utc, state, snoozed_from_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
          [
            followUpId,
            ownerId,
            row.schedule_id,
            row.schedule_version,
            followUpKey(row.occurrence_key),
            row.dose_occurrence_id,
            triggerAt,
            id,
            now,
            now,
          ],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'reminder_occurrence',
          entityId: followUpId,
          entityVersion: 1,
          action: 'reminder_occurrence.snoozed',
          fields: ['snoozedFromId', 'triggerAt'],
        });
        if (item.readAt === null) await markItemRead(c, deps, ownerId, id, now);
        return { id: followUpId, triggerAt };
      });
    },

    async markDone(id) {
      if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
      const now = deps.now().toISOString();

      return db.write(INBOX_TABLES, async (c) => {
        const item = await readOpenable(c, ownerId, id);
        if (!item) throw notFound();
        if (item.kind === 'INVENTORY') throw conflict(INVENTORY_DONE_MESSAGE, item);
        if (item.kind !== 'CUSTOM') {
          throw conflict(
            'Only your own reminders can be marked Done. Record this care from its own screen.',
            item,
          );
        }
        if (item.doneAt !== null) return item;

        // The chain: this schedule's rows that share the item's root key.
        const own = (await c.get<{ schedule_id: string; occurrence_key: string }>(
          'SELECT schedule_id, occurrence_key FROM reminder_occurrences WHERE owner_id = ? AND id = ?',
          [ownerId, id],
        ))!;
        const root = rootKey(own.occurrence_key);
        const rows = await c.all<{
          id: string;
          occurrence_key: string;
          state: string;
          read_at: string | null;
          custom_done_at: string | null;
        }>(
          `SELECT id, occurrence_key, state, read_at, custom_done_at FROM reminder_occurrences
            WHERE owner_id = ? AND schedule_id = ?`,
          [ownerId, own.schedule_id],
        );
        for (const row of rows.filter((r) => rootKey(r.occurrence_key) === root)) {
          if (row.state === 'PENDING') {
            // A follow-up nobody needs now. A state change, not a user-visible edit: no log row.
            await c.run(
              `UPDATE reminder_occurrences SET state = 'CANCELED', updated_at = ?
                WHERE owner_id = ? AND id = ?`,
              [now, ownerId, row.id],
            );
          } else if (row.state === 'AVAILABLE' && row.custom_done_at === null) {
            await c.run(
              `UPDATE reminder_occurrences
                  SET custom_done_at = ?, read_at = COALESCE(read_at, ?), updated_at = ?
                WHERE owner_id = ? AND id = ?`,
              [now, now, now, ownerId, row.id],
            );
            await recordChange(c, deps, {
              ownerId,
              entityType: 'reminder_occurrence',
              entityId: row.id,
              entityVersion: 1,
              action: 'reminder_occurrence.done',
              fields: row.read_at === null ? ['customDoneAt', 'readAt'] : ['customDoneAt'],
            });
          }
        }
        return (await readOpenable(c, ownerId, id))!;
      });
    },

    async dismiss(id) {
      if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
      const now = deps.now().toISOString();

      await db.write(INBOX_TABLES, async (c) => {
        const item = await readOpenable(c, ownerId, id);
        if (!item) throw notFound();
        const row = (await c.get<{ dismissed_at: string | null }>(
          'SELECT dismissed_at FROM reminder_occurrences WHERE owner_id = ? AND id = ?',
          [ownerId, id],
        ))!;
        if (row.dismissed_at !== null) return;
        await c.run(
          `UPDATE reminder_occurrences
              SET dismissed_at = ?, read_at = COALESCE(read_at, ?), updated_at = ?
            WHERE owner_id = ? AND id = ?`,
          [now, now, now, ownerId, id],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'reminder_occurrence',
          entityId: id,
          entityVersion: 1,
          action: 'reminder_occurrence.dismissed',
          fields: item.readAt === null ? ['dismissedAt', 'readAt'] : ['dismissedAt'],
        });
      });
    },
  };
}

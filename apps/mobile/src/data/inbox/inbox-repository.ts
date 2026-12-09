import { recordChange } from '../change-log';
import { readOwnedPetId } from '../care-records/care-record';
import type { Database, TableName } from '../database';
import type { DataDeps } from '../deps';
import { notFound } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import { isDelayed, reconcile } from '../reminders/reconcile';
import { DEFAULT_ADAPTERS, checkSourceIn } from '../reminders/reminders-repository';
import type { SourceAdapter } from '../reminders/source';
import type { SqlConnection } from '../sql';
import type { InboxItem, InboxOpenResult, InboxPage, SnoozeResult, SourceCheck } from '../types';

export interface InboxRepository {
  /**
   * Delivered reminders (`AVAILABLE`, not dismissed, pet not archived), newest to reach the inbox
   * first (`availableAt`, then ID). Done items stay listed. `petId`: unknown, malformed or another
   * owner's → `NOT_FOUND`; an archived pet's items stay hidden. Sources are not re-checked.
   */
  list(query?: { petId?: string; limit?: number; cursor?: string }): Promise<InboxPage>;
  /** The listed items with no `readAt`, by the same filter as `list`. */
  unreadCount(): Promise<number>;
  /**
   * Opens a reminder (an inbox tap or a notification tap) in one write: a pending row whose
   * trigger has passed is delivered first by the reminder pass, then a delivered item is marked
   * read once. `source` is `reminders.checkSource` for the row; opening never acts on it. Never
   * throws: an unknown, malformed or another owner's ID, or an archived pet's item, answers
   * `{ item: null, source: { available: false } }`. A dismissed item is still returned.
   */
  open(id: string): Promise<InboxOpenResult>;
  snooze(id: string): Promise<SnoozeResult>;
  markDone(id: string): Promise<InboxItem>;
  dismiss(id: string): Promise<void>;
}

/** Writes that only touch the inbox's own flags. */
const INBOX_TABLES: readonly TableName[] = ['reminder_occurrences', 'change_log'];
/** An `open` that first runs the reminder pass also declares the pass's tables. */
const PASS_TABLES: readonly TableName[] = [
  'reminder_schedules',
  'reminder_occurrences',
  'notification_handoffs',
  'dose_occurrences',
  'change_log',
];

interface ItemRow {
  id: string;
  kind: InboxItem['kind'];
  pet_id: string;
  pet_name: string;
  title: string;
  trigger_at_utc: string;
  available_at: string;
  read_at: string | null;
  custom_done_at: string | null;
  snoozed_until: string | null;
  snoozed_from_id: string | null;
}

/**
 * Delivered items of the three kinds with a source, pet not archived. The title comes from the
 * source the schedule points at.
 */
const FROM_DELIVERED = `
  FROM reminder_occurrences o
  JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
  LEFT JOIN custom_reminders cr ON cr.owner_id = s.owner_id AND cr.id = s.custom_reminder_id
  LEFT JOIN care_records r ON r.owner_id = s.owner_id AND r.id = s.care_record_id
  LEFT JOIN vaccinations v
    ON s.care_record_kind = 'VACCINE' AND v.owner_id = s.owner_id AND v.record_id = s.care_record_id
  LEFT JOIN prescriptions rx
    ON s.care_record_kind = 'PRESCRIPTION' AND rx.owner_id = s.owner_id
   AND rx.record_id = s.care_record_id
  JOIN pets p ON p.owner_id = o.owner_id
   AND p.id = CASE WHEN s.custom_reminder_id IS NOT NULL THEN cr.pet_id ELSE r.pet_id END
  WHERE o.owner_id = ? AND o.state = 'AVAILABLE' AND p.archived_at IS NULL
    AND (s.custom_reminder_id IS NOT NULL OR s.care_record_kind IN ('VACCINE', 'PRESCRIPTION'))`;

/** What the list and the unread count show: delivered and not dismissed. */
const FROM_VISIBLE = `${FROM_DELIVERED} AND o.dismissed_at IS NULL`;

/** `snoozed_until` is the item's pending follow-up (at most one, by the unique `snoozed_from_id`). */
const ITEM_COLUMNS = `
  SELECT o.id,
         CASE WHEN s.custom_reminder_id IS NOT NULL THEN 'CUSTOM' ELSE s.care_record_kind END AS kind,
         p.id AS pet_id, p.name AS pet_name,
         CASE WHEN s.custom_reminder_id IS NOT NULL THEN cr.title
              WHEN s.care_record_kind = 'VACCINE' THEN v.vaccine_name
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

interface Probe {
  state: string;
  trigger_at_utc: string;
  read_at: string | null;
  pet_archived: number | null;
}

/** What `open` has to do for this row, read before choosing which tables its write declares. */
async function probe(c: SqlConnection, ownerId: string, id: string): Promise<Probe | undefined> {
  return c.get<Probe>(
    `SELECT o.state, o.trigger_at_utc, o.read_at, p.archived_at IS NOT NULL AS pet_archived
       FROM reminder_occurrences o
       JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
       LEFT JOIN custom_reminders cr ON cr.owner_id = s.owner_id AND cr.id = s.custom_reminder_id
       LEFT JOIN care_records r ON r.owner_id = s.owner_id AND r.id = s.care_record_id
       LEFT JOIN pets p ON p.owner_id = o.owner_id
        AND p.id = CASE WHEN s.custom_reminder_id IS NOT NULL THEN cr.pet_id ELSE r.pet_id END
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
      const markRead =
        found.state === 'AVAILABLE' && found.read_at === null && found.pet_archived === 0;
      // Nothing to write: answer from a read, so watchers aren't woken for nothing.
      if (!runPass && !markRead) return db.read((c) => answer(c, id));

      return db.write(runPass ? PASS_TABLES : INBOX_TABLES, async (c) => {
        if (runPass) await reconcile(c, deps, ownerId, adapters);
        // Re-read inside the write: the pass may have suppressed it, and only a shown item is read.
        const item = await readOpenable(c, ownerId, id);
        if (item && item.readAt === null) {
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
        return answer(c, id);
      });
    },

    // RM-04 Tasks 4–5.
    async snooze() {
      throw new Error('not implemented');
    },

    async markDone() {
      throw new Error('not implemented');
    },

    async dismiss() {
      throw new Error('not implemented');
    },
  };
}

import type { DataDeps } from '../deps';
import { refreshInventoryAlerts } from '../inventory/alerts';
import { generateDoses } from './dose-generator';
import { rootKey } from './keys';
import { readReminderPreferences } from '../reminder-preferences/preferences-repository';
import type { SqlConnection } from '../sql';
import type { ReconcileResult } from '../types';
import type {
  DesiredOccurrence,
  ReminderKind,
  SourceAdapter,
  SourceContext,
  SourceRef,
} from './source';

const DELAYED_AFTER_MS = 15 * 60 * 1000;
/** The spec's outage rule: a trigger missed by more than this is suppressed, never shown. */
const OUTAGE_LIMIT_MS = 24 * 60 * 60 * 1000;

/** An inbox item that became available more than 15 minutes after its trigger. */
export function isDelayed(triggerAt: string, availableAt: string): boolean {
  return Date.parse(availableAt) - Date.parse(triggerAt) > DELAYED_AFTER_MS;
}

interface ScheduleRow {
  id: string;
  schedule_version: number;
  enabled: 0 | 1;
  suppressed_by_archive: 0 | 1;
}

interface OccurrenceRow {
  id: string;
  schedule_version: number;
  occurrence_key: string;
  trigger_at_utc: string;
  state: 'PENDING' | 'AVAILABLE' | 'CANCELED' | 'SUPPRESSED';
  snoozed_from_id: string | null;
}

interface Pass {
  c: SqlConnection;
  deps: DataDeps;
  ownerId: string;
  /** ISO UTC with milliseconds, the same form as every stored trigger, so strings compare. */
  now: string;
  result: ReconcileResult;
  /** `sourceKey` → `expiresAt`, from this pass's desired set. */
  expiries: Map<string, string>;
}

/** The `reminder_schedules` column that names a source of this kind. */
const sourceColumn = (kind: ReminderKind) =>
  kind === 'CUSTOM'
    ? 'custom_reminder_id'
    : kind === 'INVENTORY'
      ? 'inventory_alert_id'
      : 'care_record_id';

/** A source's identity, the same for what a source wants and for a stored schedule. */
const sourceId = (source: SourceRef) => `${source.kind}:${source.id}`;

const sourceKey = (source: SourceRef, occurrenceKey: string) =>
  `${sourceId(source)}\n${occurrenceKey}`;

/** The source a stored schedule belongs to; null for kinds no adapter produces yet. */
function scheduleSourceRef(s: {
  care_record_id: string | null;
  care_record_kind: string | null;
  custom_reminder_id: string | null;
  inventory_alert_id: string | null;
}): SourceRef | null {
  if (s.custom_reminder_id !== null) return { kind: 'CUSTOM', id: s.custom_reminder_id };
  if (s.inventory_alert_id !== null) return { kind: 'INVENTORY', id: s.inventory_alert_id };
  if (s.care_record_id !== null && s.care_record_kind !== null) {
    return { kind: s.care_record_kind as ReminderKind, id: s.care_record_id };
  }
  return null;
}

/**
 * What every source reads: the owner's zone and reminder preferences at `now`. Null before profile
 * setup, when the zone is a placeholder and nothing can be timed yet.
 */
export async function sourceContext(
  c: SqlConnection,
  ownerId: string,
  now: Date,
): Promise<SourceContext | null> {
  const owner = await c.get<{ time_zone: string; profile_completed_at: string | null }>(
    'SELECT time_zone, profile_completed_at FROM owners WHERE id = ?',
    [ownerId],
  );
  if (!owner || owner.profile_completed_at === null) return null;
  return {
    ownerId,
    zone: owner.time_zone,
    prefs: await readReminderPreferences(c, ownerId),
    now,
  };
}

/**
 * One reconcile pass (design steps 1–5): turns what the sources want into stored occurrences,
 * retires what they no longer want, and moves passed triggers to the inbox. Idempotent, and
 * writes no change_log rows: occurrences are derived from sources whose changes are logged.
 */
export async function reconcile(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  adapters: readonly SourceAdapter[],
): Promise<ReconcileResult> {
  const result: ReconcileResult = { added: 0, canceled: 0, suppressed: 0, available: 0 };
  const now = deps.now();
  // 1. Before profile setup the zone is a placeholder: nothing can be timed yet.
  const ctx = await sourceContext(c, ownerId, now);
  if (ctx === null) return result;

  const pass: Pass = { c, deps, ownerId, now: now.toISOString(), result, expiries: new Map() };

  // (IN-04) Open and resolve stock alerts: expiry and usable stock follow the owner's date,
  // not only inventory writes. The pass's one clock reading, so alerts and doses share a "today".
  await refreshInventoryAlerts(c, { ...deps, now: () => now }, ownerId);

  // 0. (RM-02-RX) Keep prescriptions' future doses in step before any source reads them.
  await generateDoses(c, deps, ownerId, now);

  // 2. Everything the sources want, grouped by the source (care record or custom reminder) that
  // owns the schedule.
  const bySource = new Map<string, { source: SourceRef; items: DesiredOccurrence[] }>();
  for (const adapter of adapters) {
    for (const desired of await adapter.desired(c, ctx)) {
      const id = sourceId(desired.source);
      const group = bySource.get(id) ?? { source: desired.source, items: [] };
      group.items.push(desired);
      bySource.set(id, group);
      if (desired.expiresAt) {
        pass.expiries.set(sourceKey(desired.source, desired.occurrenceKey), desired.expiresAt);
      }
    }
  }
  const kinds = [...new Set(adapters.map((a) => a.kind))];

  // RM-03: an archived pet suppresses its custom schedules, even those with no pending rows
  // (a start beyond the window, or every alert already fired), so a restore keeps them off.
  if (kinds.includes('CUSTOM')) await suppressArchivedCustom(pass);

  // 3. Schedule each source; remember the keys a live schedule still wants.
  const wanted = new Set<string>();
  for (const { source, items } of bySource.values()) {
    if (!(await scheduleSource(pass, source, items))) continue;
    for (const item of items) wanted.add(sourceKey(source, item.occurrenceKey));
  }

  // 4. and 5.
  await retireObsolete(pass, wanted, kinds);
  await deliverDue(pass);
  // A handoff only matters while its occurrence is pending.
  await c.run(
    `DELETE FROM notification_handoffs
      WHERE owner_id = ?
        AND occurrence_id IN
          (SELECT id FROM reminder_occurrences WHERE owner_id = ? AND state <> 'PENDING')`,
    [ownerId, ownerId],
  );
  return result;
}

/**
 * Step 3 for one source. Returns false when the schedule takes no new occurrences (archived pet
 * or disabled), so its keys count as unwanted.
 */
async function scheduleSource(
  p: Pass,
  source: SourceRef,
  items: DesiredOccurrence[],
): Promise<boolean> {
  const schedule = await p.c.get<ScheduleRow>(
    `SELECT id, schedule_version, enabled, suppressed_by_archive
       FROM reminder_schedules
      WHERE owner_id = ? AND ${sourceColumn(source.kind)} = ?`,
    [p.ownerId, source.id],
  );
  // PF-04: a restored pet's reminders stay off until the owner recreates them.
  if (schedule && (schedule.enabled === 0 || schedule.suppressed_by_archive === 1)) return false;

  const rows = schedule
    ? await p.c.all<OccurrenceRow>(
        `SELECT id, schedule_version, occurrence_key, trigger_at_utc, state, snoozed_from_id
           FROM reminder_occurrences WHERE owner_id = ? AND schedule_id = ?`,
        [p.ownerId, schedule.id],
      )
    : [];
  // Shown (AVAILABLE) or given up on (SUPPRESSED) in any version: never remind again.
  const done = new Set(
    rows
      .filter((r) => r.state === 'AVAILABLE' || r.state === 'SUPPRESSED')
      .map((r) => r.occurrence_key),
  );
  const current = new Map(
    rows
      .filter((r) => r.schedule_version === schedule?.schedule_version)
      .map((r) => [r.occurrence_key, r]),
  );

  let timingChanged = false;
  // What the schedule's pending version should hold; `kept` rows are already stored.
  const plan: { key: string; trigger: string; kept: boolean; dose?: string }[] = [];
  for (const item of items) {
    if (done.has(item.occurrenceKey)) continue;
    const trigger = item.plannedTrigger > p.now ? item.plannedTrigger : item.lateTrigger;
    const row = current.get(item.occurrenceKey);
    if (row?.state === 'PENDING') {
      // Its trigger has passed (the OS may have shown it): step 5 delivers it; never move it.
      if (row.trigger_at_utc <= p.now) continue;
      // On time, or an earlier late adjustment still ahead (never pushed later). A row that
      // merely lies ahead of a passed planned time was made under old settings: it moves.
      const lateAdjustment =
        item.plannedTrigger <= p.now &&
        item.lateTrigger !== null &&
        row.trigger_at_utc <= item.lateTrigger;
      if (row.trigger_at_utc === item.plannedTrigger || lateAdjustment) {
        plan.push({
          key: item.occurrenceKey,
          trigger: row.trigger_at_utc,
          kept: true,
          dose: item.doseOccurrenceId,
        });
        continue;
      }
      timingChanged = true;
      if (trigger !== null) {
        plan.push({ key: item.occurrenceKey, trigger, kept: false, dose: item.doseOccurrenceId });
      }
    } else if (trigger !== null) {
      // Canceled in this version and wanted again: the unique key needs a new version.
      if (row) timingChanged = true;
      plan.push({ key: item.occurrenceKey, trigger, kept: false, dose: item.doseOccurrenceId });
    }
  }

  if (!schedule) {
    if (plan.length === 0) return true;
    const id = p.deps.newId();
    if (source.kind === 'CUSTOM' || source.kind === 'INVENTORY') {
      // `customReminders.create` writes a custom schedule; a missing one is made here all the
      // same. A stock alert's schedule (RM-02-IN) is always made here.
      await p.c.run(
        `INSERT INTO reminder_schedules (id, owner_id, ${sourceColumn(source.kind)}, created_at,
           updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [id, p.ownerId, source.id, p.now, p.now],
      );
    } else {
      await p.c.run(
        `INSERT INTO reminder_schedules
           (id, owner_id, care_record_id, care_record_kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, p.ownerId, source.id, source.kind, p.now, p.now],
      );
    }
    for (const entry of plan) await insertOccurrence(p, id, 1, entry);
    return true;
  }

  if (!timingChanged) {
    for (const entry of plan) {
      if (!entry.kept) {
        await insertOccurrence(p, schedule.id, schedule.schedule_version, entry);
      }
    }
    return true;
  }

  // A timing change moves the whole schedule: one pending version per schedule at a time.
  const version = schedule.schedule_version + 1;
  await p.c.run(
    `UPDATE reminder_schedules
        SET schedule_version = ?, version = version + 1, updated_at = ?
      WHERE owner_id = ? AND id = ?`,
    [version, p.now, p.ownerId, schedule.id],
  );
  // RM-04: a pending snooze follow-up whose root is still wanted moves to the new version, so
  // the cancel below spares it. Its `~snooze:` key never matches a plan key. One whose root is no
  // longer wanted stays behind and is canceled (step 4 would cancel it anyway).
  const wantedRoots = new Set(items.map((item) => item.occurrenceKey));
  for (const row of rows) {
    if (
      row.state === 'PENDING' &&
      row.snoozed_from_id !== null &&
      row.trigger_at_utc > p.now &&
      wantedRoots.has(rootKey(row.occurrence_key))
    ) {
      await p.c.run(
        `UPDATE reminder_occurrences SET schedule_version = ?, updated_at = ?
          WHERE owner_id = ? AND id = ?`,
        [version, p.now, p.ownerId, row.id],
      );
    }
  }
  // Passed triggers stay pending for step 5, which delivers them in this same pass.
  const { changes } = await p.c.run(
    `UPDATE reminder_occurrences SET state = 'CANCELED', updated_at = ?
      WHERE owner_id = ? AND schedule_id = ? AND schedule_version < ?
        AND state = 'PENDING' AND trigger_at_utc > ?`,
    [p.now, p.ownerId, schedule.id, version, p.now],
  );
  p.result.canceled += changes;
  for (const entry of plan) await insertOccurrence(p, schedule.id, version, entry);
  return true;
}

async function insertOccurrence(
  p: Pass,
  scheduleId: string,
  scheduleVersion: number,
  entry: { key: string; trigger: string; dose?: string },
): Promise<void> {
  await p.c.run(
    `INSERT INTO reminder_occurrences
       (id, owner_id, schedule_id, schedule_version, occurrence_key, dose_occurrence_id,
        trigger_at_utc, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
    [
      p.deps.newId(),
      p.ownerId,
      scheduleId,
      scheduleVersion,
      entry.key,
      entry.dose ?? null,
      entry.trigger,
      p.now,
      p.now,
    ],
  );
  p.result.added += 1;
}

/**
 * Step 4: pending occurrences their source no longer wants. Only schedules of the kinds this
 * pass's adapters cover, so a source without an adapter is never retired by mistake.
 */
async function retireObsolete(
  p: Pass,
  wanted: ReadonlySet<string>,
  kinds: readonly ReminderKind[],
): Promise<void> {
  const careKinds = kinds.filter((k) => k !== 'CUSTOM' && k !== 'INVENTORY');
  if (careKinds.length > 0) {
    const rows = await p.c.all<RetireRow>(
      `SELECT o.id, o.occurrence_key, s.id AS schedule_id, s.care_record_id AS source_id,
              s.care_record_kind AS kind, pet.archived_at
         FROM reminder_occurrences o
         JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
         JOIN care_records r ON r.owner_id = s.owner_id AND r.id = s.care_record_id
         JOIN pets pet ON pet.owner_id = r.owner_id AND pet.id = r.pet_id
        WHERE o.owner_id = ? AND o.state = 'PENDING'
          AND s.care_record_kind IN (${careKinds.map(() => '?').join(', ')})`,
      [p.ownerId, ...careKinds],
    );
    await retireRows(p, wanted, rows);
  }
  if (kinds.includes('CUSTOM')) await retireRows(p, wanted, await readRetirableCustom(p));
  if (kinds.includes('INVENTORY')) await retireInventory(p, wanted);
}

/**
 * RM-02-IN: a stock alert's pending reminder whose alert resolved (or whose supply was archived)
 * is canceled while its trigger is still ahead. A passed one (the OS may have shown it) is left to
 * step 5, as for custom reminders. For an archived supply that delivers a row the inbox hides
 * (it shows no archived supply's items), so nothing reaches the owner. Never suppressed: a supply
 * has no restore.
 */
async function retireInventory(p: Pass, wanted: ReadonlySet<string>): Promise<void> {
  const rows = await p.c.all<{ id: string; occurrence_key: string; source_id: string }>(
    `SELECT o.id, o.occurrence_key, s.inventory_alert_id AS source_id
       FROM reminder_occurrences o
       JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
      WHERE o.owner_id = ? AND o.state = 'PENDING' AND o.trigger_at_utc > ?
        AND s.inventory_alert_id IS NOT NULL`,
    [p.ownerId, p.now],
  );
  for (const row of rows) {
    const key = rootKey(row.occurrence_key);
    if (wanted.has(sourceKey({ kind: 'INVENTORY', id: row.source_id }, key))) continue;
    await setState(p, row.id, 'CANCELED');
    p.result.canceled += 1;
  }
}

interface RetireRow {
  id: string;
  occurrence_key: string;
  schedule_id: string;
  source_id: string;
  kind: ReminderKind;
  archived_at: string | null;
}

/**
 * RM-03: pending custom occurrences whose trigger is still ahead. A passed one (the OS may have
 * shown it) is left to step 5 even if the reminder was moved or disabled, so it reaches the inbox
 * instead of being canceled. Vaccines and prescriptions keep RM-02's rule.
 */
function readRetirableCustom(p: Pass): Promise<RetireRow[]> {
  return p.c.all<RetireRow>(
    `SELECT o.id, o.occurrence_key, s.id AS schedule_id, s.custom_reminder_id AS source_id,
            'CUSTOM' AS kind, pet.archived_at
       FROM reminder_occurrences o
       JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
       JOIN custom_reminders cr ON cr.owner_id = s.owner_id AND cr.id = s.custom_reminder_id
       JOIN pets pet ON pet.owner_id = cr.owner_id AND pet.id = cr.pet_id
      WHERE o.owner_id = ? AND o.state = 'PENDING' AND o.trigger_at_utc > ?`,
    [p.ownerId, p.now],
  );
}

/**
 * Unwanted rows: an archived pet suppresses them (and flags the schedule), anything else cancels.
 * RM-04: a snooze follow-up is wanted while its root key is, so it goes when its root would.
 */
async function retireRows(
  p: Pass,
  wanted: ReadonlySet<string>,
  rows: readonly RetireRow[],
): Promise<void> {
  for (const row of rows) {
    const key = rootKey(row.occurrence_key);
    if (wanted.has(sourceKey({ kind: row.kind, id: row.source_id }, key))) continue;
    if (row.archived_at === null) {
      await setState(p, row.id, 'CANCELED');
      p.result.canceled += 1;
      continue;
    }
    await setState(p, row.id, 'SUPPRESSED');
    p.result.suppressed += 1;
    await p.c.run(
      `UPDATE reminder_schedules
          SET suppressed_by_archive = 1, version = version + 1, updated_at = ?
        WHERE owner_id = ? AND id = ? AND suppressed_by_archive = 0`,
      [p.now, p.ownerId, row.schedule_id],
    );
  }
}

/** RM-03: flags every custom schedule whose pet is archived (see the call in `reconcile`). */
async function suppressArchivedCustom(p: Pass): Promise<void> {
  await p.c.run(
    `UPDATE reminder_schedules
        SET suppressed_by_archive = 1, version = version + 1, updated_at = ?
      WHERE owner_id = ? AND suppressed_by_archive = 0
        AND custom_reminder_id IN
          (SELECT cr.id FROM custom_reminders cr
             JOIN pets pet ON pet.owner_id = cr.owner_id AND pet.id = cr.pet_id
            WHERE cr.owner_id = ? AND pet.archived_at IS NOT NULL)`,
    [p.now, p.ownerId, p.ownerId],
  );
}

/**
 * Step 5: passed triggers reach the inbox, in this order: expired (a dose whose next dose is due)
 * → suppressed, even if the OS was handed it (Expo drops triggers that passed while the phone was
 * off); handed to the OS → on time; missed by more than 24 hours → suppressed; else now (delayed).
 */
async function deliverDue(p: Pass): Promise<void> {
  const rows = await p.c.all<{
    id: string;
    trigger_at_utc: string;
    handed: string | null;
    care_record_id: string | null;
    care_record_kind: string | null;
    custom_reminder_id: string | null;
    inventory_alert_id: string | null;
    occurrence_key: string;
  }>(
    `SELECT o.id, o.trigger_at_utc, h.occurrence_id AS handed, s.care_record_id,
            s.care_record_kind, s.custom_reminder_id, s.inventory_alert_id, o.occurrence_key
       FROM reminder_occurrences o
       JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
       LEFT JOIN notification_handoffs h ON h.owner_id = o.owner_id AND h.occurrence_id = o.id
      WHERE o.owner_id = ? AND o.state = 'PENDING' AND o.trigger_at_utc <= ?`,
    [p.ownerId, p.now],
  );
  const nowMs = Date.parse(p.now);
  for (const row of rows) {
    const source = scheduleSourceRef(row);
    // RM-04: a snooze follow-up expires with its root (a dose's next dose, the next day's alert).
    const expiresAt =
      source === null ? undefined : p.expiries.get(sourceKey(source, rootKey(row.occurrence_key)));
    if (expiresAt !== undefined && expiresAt <= p.now) {
      await setState(p, row.id, 'SUPPRESSED');
      p.result.suppressed += 1;
    } else if (row.handed !== null) {
      // The OS showed it on time.
      await setState(p, row.id, 'AVAILABLE', row.trigger_at_utc);
      p.result.available += 1;
    } else if (nowMs - Date.parse(row.trigger_at_utc) <= OUTAGE_LIMIT_MS) {
      await setState(p, row.id, 'AVAILABLE', p.now);
      p.result.available += 1;
    } else {
      await setState(p, row.id, 'SUPPRESSED');
      p.result.suppressed += 1;
    }
  }
}

async function setState(
  p: Pass,
  id: string,
  state: 'AVAILABLE' | 'CANCELED' | 'SUPPRESSED',
  availableAt: string | null = null,
): Promise<void> {
  await p.c.run(
    `UPDATE reminder_occurrences SET state = ?, available_at = ?, updated_at = ?
      WHERE owner_id = ? AND id = ? AND state = 'PENDING'`,
    [state, availableAt, p.now, p.ownerId, id],
  );
}

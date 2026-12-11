import { localParts } from '@pawcare/core';
import type { DataDeps } from '../deps';
import type { SqlConnection } from '../sql';
import type { ArchiveBlockingVisit } from '../types';

/**
 * PF-04: every Planned visit of the pet, past or upcoming (D-ERD-2), by start then ID, each in its
 * own zone. A past one (`needsUpdate`) needs an outcome (AP-05) or a cancel before the archive.
 */
export async function readBlockingVisits(
  c: SqlConnection,
  ownerId: string,
  petId: string,
  now: Date,
): Promise<ArchiveBlockingVisit[]> {
  const rows = await c.all<{
    record_id: string;
    title: string;
    starts_at_utc: string;
    time_zone: string;
  }>(
    `SELECT record_id, title, starts_at_utc, time_zone FROM appointments
      WHERE owner_id = ? AND pet_id = ? AND status = 'PLANNED'
      ORDER BY starts_at_utc, record_id`,
    [ownerId, petId],
  );
  const at = now.toISOString();
  return rows.map((row) => {
    const start = localParts(row.starts_at_utc, row.time_zone);
    return {
      id: row.record_id,
      title: row.title,
      localStartDate: start.date,
      localStartTime: start.time,
      timeZone: row.time_zone,
      needsUpdate: row.starts_at_utc <= at,
    };
  });
}

/**
 * PF-04: a care record (alias `r`) that can still remind (status only, no dates): an `ACTIVE`
 * vaccination with an unfulfilled due item, or an `ACTIVE`, fixed-daily, not stopped
 * prescription. Appointments never count: a Planned visit blocks the archive.
 */
const LIVE_CARE = `r.status = 'ACTIVE'
  AND ((r.kind = 'VACCINE' AND EXISTS (
         SELECT 1 FROM vaccine_due_items d
          WHERE d.owner_id = r.owner_id AND d.vaccination_id = r.id
            AND d.fulfilled_by_vaccination_id IS NULL))
    OR (r.kind = 'PRESCRIPTION' AND EXISTS (
         SELECT 1 FROM prescriptions x
          WHERE x.owner_id = r.owner_id AND x.record_id = r.id
            AND x.schedule_mode = 'FIXED_DAILY' AND x.stopped_at IS NULL)))`;

/**
 * SQL over the pet alias `p`: 1 while a reminder of the pet is off because of an archive and its
 * source can still remind, so "Turn reminders back on" would bring something back. It starts from
 * the pet's own sources (indexed by pet) and joins each one's schedule by its unique source column.
 */
export const REMINDERS_OFF_SQL = `(EXISTS (
    SELECT 1 FROM care_records r
      JOIN reminder_schedules rs ON rs.owner_id = r.owner_id AND rs.care_record_id = r.id
     WHERE r.owner_id = p.owner_id AND r.pet_id = p.id AND rs.suppressed_by_archive = 1
       AND ${LIVE_CARE})
  OR EXISTS (
    SELECT 1 FROM custom_reminders cr
      JOIN reminder_schedules rs ON rs.owner_id = cr.owner_id AND rs.custom_reminder_id = cr.id
     WHERE cr.owner_id = p.owner_id AND cr.pet_id = p.id AND cr.enabled = 1
       AND rs.suppressed_by_archive = 1))`;

/**
 * PF-04, in the archive's write: flags every reminder schedule of the pet, and creates a flagged
 * schedule for each source that can still remind but has none yet (the pass would otherwise create
 * an unflagged one after a restore). The pass then suppresses the waiting reminders.
 */
export async function suppressPetReminders(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  petId: string,
  at: string,
): Promise<void> {
  await c.run(
    `UPDATE reminder_schedules
        SET suppressed_by_archive = 1, version = version + 1, updated_at = ?
      WHERE owner_id = ? AND suppressed_by_archive = 0
        AND (care_record_id IN (SELECT id FROM care_records WHERE owner_id = ? AND pet_id = ?)
          OR custom_reminder_id IN
             (SELECT id FROM custom_reminders WHERE owner_id = ? AND pet_id = ?))`,
    [at, ownerId, ownerId, petId, ownerId, petId],
  );
  const care = await c.all<{ id: string; kind: 'VACCINE' | 'PRESCRIPTION' }>(
    `SELECT r.id, r.kind FROM care_records r
      WHERE r.owner_id = ? AND r.pet_id = ? AND ${LIVE_CARE}
        AND NOT EXISTS (SELECT 1 FROM reminder_schedules s
                         WHERE s.owner_id = r.owner_id AND s.care_record_id = r.id)
      ORDER BY r.id`,
    [ownerId, petId],
  );
  for (const record of care) {
    await c.run(
      `INSERT INTO reminder_schedules
         (id, owner_id, care_record_id, care_record_kind, suppressed_by_archive, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
      [deps.newId(), ownerId, record.id, record.kind, at, at],
    );
  }
  const custom = await c.all<{ id: string }>(
    `SELECT cr.id FROM custom_reminders cr
      WHERE cr.owner_id = ? AND cr.pet_id = ? AND cr.enabled = 1
        AND NOT EXISTS (SELECT 1 FROM reminder_schedules s
                         WHERE s.owner_id = cr.owner_id AND s.custom_reminder_id = cr.id)
      ORDER BY cr.id`,
    [ownerId, petId],
  );
  for (const reminder of custom) {
    await c.run(
      `INSERT INTO reminder_schedules
         (id, owner_id, custom_reminder_id, suppressed_by_archive, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
      [deps.newId(), ownerId, reminder.id, at, at],
    );
  }
}

/**
 * PF-04, the owner's "Turn reminders back on": every schedule of the pet that an archive turned
 * off is on again as a new schedule version, and the reminders suppressed since the archive (the
 * schedule's `updated_at` while flagged is when it was turned off) are canceled so the pass can
 * plan their keys again: all of those for vaccines and prescriptions (a vaccine reminder that fell
 * during the archive then arrives late if its due date is still ahead; a past dose gets nothing),
 * only those still ahead for custom reminders (an old alert is never sent late). A reminder given
 * up before the archive (for example by the 24-hour outage rule) stays given up. Returns how many
 * schedules were turned on. A custom reminder the owner switched off stays off.
 */
export async function resumePetReminders(
  c: SqlConnection,
  ownerId: string,
  petId: string,
  at: string,
): Promise<number> {
  const schedules = await c.all<{ id: string; custom: number; flagged_at: string }>(
    `SELECT s.id, s.custom_reminder_id IS NOT NULL AS custom, s.updated_at AS flagged_at
       FROM reminder_schedules s
      WHERE s.owner_id = ? AND s.suppressed_by_archive = 1
        AND (s.care_record_id IN (SELECT id FROM care_records WHERE owner_id = ? AND pet_id = ?)
          OR s.custom_reminder_id IN
             (SELECT id FROM custom_reminders WHERE owner_id = ? AND pet_id = ?))
      ORDER BY s.id`,
    [ownerId, ownerId, petId, ownerId, petId],
  );
  for (const schedule of schedules) {
    await c.run(
      `UPDATE reminder_schedules
          SET suppressed_by_archive = 0, schedule_version = schedule_version + 1,
              version = version + 1, updated_at = ?
        WHERE owner_id = ? AND id = ?`,
      [at, ownerId, schedule.id],
    );
    await c.run(
      `UPDATE reminder_occurrences SET state = 'CANCELED', updated_at = ?
        WHERE owner_id = ? AND schedule_id = ? AND state = 'SUPPRESSED' AND updated_at >= ?
          AND (? = 0 OR trigger_at_utc > ?)`,
      [at, ownerId, schedule.id, schedule.flagged_at, schedule.custom, at],
    );
  }
  return schedules.length;
}

import { localParts } from '@pawcare/core';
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

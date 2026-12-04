import type { SqlConnection } from '../sql';

/** A prescription whose daily times produce doses (RM-02-RX). */
export interface EligiblePrescription {
  id: string;
  timeZone: string;
  scheduleVersion: number;
  startsOn: string;
  endsOn: string | null;
  /** `HH:MM`, ascending. */
  dailyTimes: string[];
}

/**
 * This owner's prescriptions that get doses: a fixed daily schedule, an ACTIVE care record and a
 * pet that isn't archived, and not stopped (VC-03). Two queries, not one per prescription.
 */
export async function readEligiblePrescriptions(
  c: SqlConnection,
  ownerId: string,
): Promise<EligiblePrescription[]> {
  const rows = await c.all<{
    id: string;
    time_zone: string;
    schedule_version: number;
    starts_on: string;
    ends_on: string | null;
  }>(
    `SELECT p.record_id AS id, p.time_zone, p.schedule_version, p.starts_on, p.ends_on
       FROM prescriptions p
       JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
       JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
      WHERE p.owner_id = ? AND p.schedule_mode = 'FIXED_DAILY'
        AND r.status = 'ACTIVE' AND pet.archived_at IS NULL AND p.stopped_at IS NULL
      ORDER BY p.record_id`,
    [ownerId],
  );
  if (rows.length === 0) return [];
  const times = await c.all<{ prescription_id: string; local_time: string }>(
    `SELECT prescription_id, local_time FROM prescription_times
      WHERE owner_id = ? AND prescription_id IN (${rows.map(() => '?').join(', ')})
      ORDER BY local_time`,
    [ownerId, ...rows.map((r) => r.id)],
  );
  return rows.map((row) => ({
    id: row.id,
    timeZone: row.time_zone,
    scheduleVersion: row.schedule_version,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    dailyTimes: times
      .filter((t) => t.prescription_id === row.id)
      .map((t) => t.local_time.slice(0, 5)),
  }));
}

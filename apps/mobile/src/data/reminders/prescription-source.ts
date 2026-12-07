import { readEligiblePrescriptions } from '../prescriptions/eligibility';
import { nextScheduledAfter } from './dose-generator';
import type { DesiredOccurrence, SourceAdapter } from './source';

/**
 * Doses older than this are left out of the desired set: their reminders are past every delivery
 * limit (24 hours, the next dose), so step 4 may cancel them. Newer passed doses stay in, so step 5
 * applies those limits instead.
 */
const DESIRED_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

interface DoseRow {
  id: string;
  prescription_id: string;
  scheduled_at_utc: string;
  logged: number;
}

/**
 * RM-02-RX: one reminder per valid dose of an eligible prescription (fixed daily, ACTIVE record,
 * pet not archived), at the dose's instant. A dose whose time passed before its reminder existed
 * gets none (`lateTrigger: null`, the spec's "skip past triggers"). `expiresAt` is the next dose
 * of the same prescription: no dose reminder is shown after it is due. A logged dose has no
 * reminder (it is dropped after `expiresAt` is worked out, so the dose before it still ends at
 * it). The schedule is checked too, since after the app was closed past the 14-day window the
 * next stored dose may be days later.
 */
export const prescriptionSource: SourceAdapter = {
  kind: 'PRESCRIPTION',

  async desired(c, { ownerId, now }) {
    const since = new Date(now.getTime() - DESIRED_LOOKBACK_MS).toISOString();
    const rows = await c.all<DoseRow>(
      `SELECT d.id, d.prescription_id, d.scheduled_at_utc, l.id IS NOT NULL AS logged
         FROM dose_occurrences d
         LEFT JOIN dose_logs l ON l.owner_id = d.owner_id AND l.dose_occurrence_id = d.id
         JOIN prescriptions p ON p.owner_id = d.owner_id AND p.record_id = d.prescription_id
         JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
         JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
        WHERE d.owner_id = ? AND d.invalidated_at IS NULL AND d.scheduled_at_utc >= ?
          AND p.schedule_mode = 'FIXED_DAILY' AND r.status = 'ACTIVE'
          AND pet.archived_at IS NULL AND p.stopped_at IS NULL
        ORDER BY d.prescription_id, d.scheduled_at_utc`,
      [ownerId, since],
    );
    const schedules = new Map((await readEligiblePrescriptions(c, ownerId)).map((p) => [p.id, p]));
    // `expiresAt` is worked out over every valid dose; logged ones are dropped only afterwards.
    return rows
      .map((row, i): DesiredOccurrence & { logged: boolean } => {
        const next = rows[i + 1];
        const rx = schedules.get(row.prescription_id);
        // The earlier of the next stored dose and the schedule's next dose: after a gap (the app
        // closed past the window) the next stored dose can be days later than the real next dose.
        const candidates = [
          next?.prescription_id === row.prescription_id ? next.scheduled_at_utc : null,
          rx ? nextScheduledAfter(rx, row.scheduled_at_utc) : null,
        ].filter((t): t is string => t !== null);
        const expiresAt = candidates.length > 0 ? candidates.sort()[0]! : null;
        return {
          careRecordId: row.prescription_id,
          kind: 'PRESCRIPTION',
          occurrenceKey: `dose:${row.id}`,
          plannedTrigger: row.scheduled_at_utc,
          lateTrigger: null,
          doseOccurrenceId: row.id,
          expiresAt,
          logged: row.logged === 1,
        };
      })
      .filter((o) => !o.logged)
      .map(({ logged: _logged, ...o }) => o);
  },
};

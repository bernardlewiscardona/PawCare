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
}

/**
 * RM-02-RX: one reminder per valid dose of an eligible prescription (fixed daily, ACTIVE record,
 * pet not archived), at the dose's instant. A dose whose time passed before its reminder existed
 * gets none (`lateTrigger: null`, the spec's "skip past triggers"). `expiresAt` is the next dose
 * of the same prescription: no dose reminder is shown after it is due.
 */
export const prescriptionSource: SourceAdapter = {
  kind: 'PRESCRIPTION',

  async desired(c, { ownerId, now }) {
    const since = new Date(now.getTime() - DESIRED_LOOKBACK_MS).toISOString();
    const rows = await c.all<DoseRow>(
      `SELECT d.id, d.prescription_id, d.scheduled_at_utc
         FROM dose_occurrences d
         JOIN prescriptions p ON p.owner_id = d.owner_id AND p.record_id = d.prescription_id
         JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
         JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
        WHERE d.owner_id = ? AND d.invalidated_at IS NULL AND d.scheduled_at_utc >= ?
          AND p.schedule_mode = 'FIXED_DAILY' AND r.status = 'ACTIVE'
          AND pet.archived_at IS NULL
        ORDER BY d.prescription_id, d.scheduled_at_utc`,
      [ownerId, since],
    );
    return rows.map((row, i): DesiredOccurrence => {
      const next = rows[i + 1];
      return {
        careRecordId: row.prescription_id,
        kind: 'PRESCRIPTION',
        occurrenceKey: `dose:${row.id}`,
        plannedTrigger: row.scheduled_at_utc,
        lateTrigger: null,
        doseOccurrenceId: row.id,
        expiresAt: next?.prescription_id === row.prescription_id ? next.scheduled_at_utc : null,
      };
    });
  },
};

import { addDays, localDate, nextDeliveryAt, resolveLocalTime } from '@pawcare/core';
import type { DesiredOccurrence, SourceAdapter } from './source';

interface DueRow {
  id: string;
  record_id: string;
  due_on: string;
}

/** Unfulfilled due dates of active vaccine records on pets that are not archived. */
export const vaccineSource: SourceAdapter = {
  kind: 'VACCINE',

  async desired(c, { ownerId, zone, prefs, now }) {
    const rows = await c.all<DueRow>(
      `SELECT d.id AS id, d.vaccination_id AS record_id, d.due_on AS due_on
         FROM vaccine_due_items d
         JOIN care_records r ON r.owner_id = d.owner_id AND r.id = d.vaccination_id
         JOIN pets p ON p.owner_id = d.owner_id AND p.id = d.pet_id
        WHERE d.owner_id = ?
          AND d.fulfilled_by_vaccination_id IS NULL
          AND r.status = 'ACTIVE'
          AND p.archived_at IS NULL
        ORDER BY d.due_on, d.id`,
      [ownerId],
    );
    const today = localDate(zone, now);
    const time = prefs.dateOnlyDeliveryTime;

    return rows.map((row): DesiredOccurrence => {
      const planned = resolveLocalTime(addDays(row.due_on, -prefs.vaccineLeadDays), time, zone);
      let lateTrigger: string | null = null;
      if (row.due_on >= today) {
        const next = nextDeliveryAt(time, zone, now).instant;
        // A delivery after the due date would be stale: tell the owner now instead.
        lateTrigger = localDate(zone, new Date(next)) > row.due_on ? now.toISOString() : next;
      }
      return {
        careRecordId: row.record_id,
        kind: 'VACCINE',
        occurrenceKey: `vaccine-due:${row.id}:${row.due_on}`,
        plannedTrigger: planned.instant,
        lateTrigger,
      };
    });
  },
};

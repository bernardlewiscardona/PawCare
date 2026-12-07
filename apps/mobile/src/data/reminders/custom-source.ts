import { addDays, customTriggers, localDate } from '@pawcare/core';
import { DOSE_LOOKAHEAD_DAYS } from './dose-generator';
import type { DesiredOccurrence, SourceAdapter } from './source';

/**
 * Local dates before today still in the desired set (the same 14 days as `prescriptionSource`'s
 * lookback): yesterday's alert, shown by the OS while the app was closed, stays wanted so step 5
 * delivers it instead of step 4 canceling it. A past date with no row is never created
 * (`lateTrigger: null`), so nothing is back-filled.
 */
const LOOKBACK_DAYS = 14;

interface CustomRow {
  id: string;
  starts_at_local: string;
  repeated_time: 'EARLIER' | 'LATER' | null;
  recurrence: 'NONE' | 'DAILY';
  ends_on: string | null;
}

/**
 * RM-03: the enabled custom reminders of active pets, in the owner's zone. A one-off has one
 * alert at its start (`custom:{id}:{YYYY-MM-DDTHH:MM}`); a daily reminder one per local date
 * (`custom:{id}:{YYYY-MM-DD}`) from today through 13 days ahead, within `[start date, endsOn]`,
 * each expiring at the next day's trigger (none on `endsOn`).
 */
export const customSource: SourceAdapter = {
  kind: 'CUSTOM',

  async desired(c, { ownerId, zone, now }) {
    const rows = await c.all<CustomRow>(
      `SELECT r.id, r.starts_at_local, r.repeated_time, r.recurrence, r.ends_on
         FROM custom_reminders r
         JOIN pets p ON p.owner_id = r.owner_id AND p.id = r.pet_id
        WHERE r.owner_id = ? AND r.enabled = 1 AND p.archived_at IS NULL
        ORDER BY r.id`,
      [ownerId],
    );
    const today = localDate(zone, now);
    const from = addDays(today, -LOOKBACK_DAYS);
    const to = addDays(today, DOSE_LOOKAHEAD_DAYS - 1);

    return rows.flatMap((row) =>
      customTriggers(
        {
          startsAtLocal: row.starts_at_local,
          repeatedTime: row.repeated_time,
          recurrence: row.recurrence,
          endsOn: row.ends_on,
          timeZone: zone,
        },
        from,
        to,
      ).map((t): DesiredOccurrence => ({
        source: { kind: 'CUSTOM', id: row.id },
        occurrenceKey: `custom:${row.id}:${t.slot}`,
        plannedTrigger: t.instant,
        lateTrigger: null,
        expiresAt: t.expiresAt,
      })),
    );
  },
};

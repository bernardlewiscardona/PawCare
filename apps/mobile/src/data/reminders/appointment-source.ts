import type { DesiredOccurrence, SourceAdapter } from './source';

const MINUTE = 60_000;
/** RM-02-AP: when the chosen lead time has passed, an hour before the start is the fallback. */
const FALLBACK_MINUTES = 60;

/** A visit's reminder key. It carries the start, so a moved visit (AP-03) gets a new reminder. */
export const appointmentKey = (recordId: string, startsAt: string) =>
  `appointment:${recordId}:${startsAt}`;

interface VisitRow {
  record_id: string;
  starts_at_utc: string;
}

/**
 * One reminder per Planned visit that hasn't started, for pets that aren't archived: the owner's
 * lead time before the start (an hour before as the late fallback, else none) and never after the
 * start (`expiresAt`). The visit's instant is used, so the owner's zone doesn't matter.
 */
export const appointmentSource: SourceAdapter = {
  kind: 'APPOINTMENT',

  async desired(c, { ownerId, prefs, now }) {
    const rows = await c.all<VisitRow>(
      `SELECT a.record_id AS record_id, a.starts_at_utc AS starts_at_utc
         FROM appointments a
         JOIN pets p ON p.owner_id = a.owner_id AND p.id = a.pet_id
        WHERE a.owner_id = ? AND a.status = 'PLANNED' AND a.starts_at_utc > ?
          AND p.archived_at IS NULL
        ORDER BY a.starts_at_utc, a.record_id`,
      [ownerId, now.toISOString()],
    );
    const before = (startsAt: string, minutes: number) =>
      new Date(Date.parse(startsAt) - minutes * MINUTE).toISOString();

    return rows.map((row): DesiredOccurrence => {
      const fallback = before(row.starts_at_utc, FALLBACK_MINUTES);
      return {
        source: { kind: 'APPOINTMENT', id: row.record_id },
        occurrenceKey: appointmentKey(row.record_id, row.starts_at_utc),
        plannedTrigger: before(row.starts_at_utc, prefs.appointmentLeadMinutes),
        lateTrigger: Date.parse(fallback) > now.getTime() ? fallback : null,
        expiresAt: row.starts_at_utc,
      };
    });
  },
};

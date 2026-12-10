import { addDays, localDate, resolveLocalTime } from '@pawcare/core';
import type { DataDeps } from '../deps';
import { readEligiblePrescriptions, type EligiblePrescription } from '../prescriptions/eligibility';
import type { SqlConnection } from '../sql';

/** Doses are kept this many days ahead; the reminder pass tops the window up each time it runs. */
export const DOSE_LOOKAHEAD_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

interface DoseRow {
  id: string;
  scheduled_at_utc: string;
  schedule_version: number;
  invalidated_at: string | null;
  logged: number;
}

/** What decides a schedule's dose instants. */
export type DoseSchedule = Pick<
  EligiblePrescription,
  'timeZone' | 'startsOn' | 'endsOn' | 'dailyTimes'
>;

/**
 * The schedule's dose instants with `from <= instant <= to` (ISO UTC), sorted, in its zone. A time
 * in a spring-forward gap moves to the first valid time and a repeated time takes its first instant
 * (`resolveLocalTime`); two times that land on one instant make one dose. VC-02-EDIT uses it for
 * the doses a Stop cancelled.
 */
export function scheduledInstantsBetween(rx: DoseSchedule, from: string, to: string): string[] {
  const out = new Set<string>();
  const last = localDate(rx.timeZone, new Date(to));
  let date = localDate(rx.timeZone, new Date(from));
  if (date < rx.startsOn) date = rx.startsOn;
  const end = rx.endsOn !== null && rx.endsOn < last ? rx.endsOn : last;
  for (; date <= end; date = addDays(date, 1)) {
    for (const time of rx.dailyTimes) {
      const { instant } = resolveLocalTime(date, time, rx.timeZone);
      if (instant >= from && instant <= to) out.add(instant);
    }
  }
  return [...out].sort();
}

/** RM-02-RX: the future doses (`> now`, `<= until`) of one prescription, in its zone. */
function desiredInstants(rx: EligiblePrescription, now: string, until: Date): string[] {
  return scheduledInstantsBetween(rx, now, until.toISOString()).filter((i) => i > now);
}

/**
 * The schedule's next dose instant after `instant`, whether or not its row exists yet (doses are
 * only created ahead of now). Null when the course ends first. Used as a dose reminder's expiry.
 */
export function nextScheduledAfter(rx: EligiblePrescription, instant: string): string | null {
  const first = localDate(rx.timeZone, new Date(instant));
  let best: string | null = null;
  // A daily schedule's next dose falls on the same or the next local date (or never).
  for (const date of [first, addDays(first, 1)]) {
    if (date < rx.startsOn || (rx.endsOn !== null && date > rx.endsOn)) continue;
    for (const time of rx.dailyTimes) {
      const next = resolveLocalTime(date, time, rx.timeZone).instant;
      if (next > instant && (best === null || next < best)) best = next;
    }
  }
  return best;
}

/**
 * Step 0 of the reminder pass (RM-02-RX design): keeps each prescription's future doses equal to
 * its schedule. Past doses are never created, changed or invalidated, so a back-dated start, a
 * zone change, a restored pet or an edit never invents doses that "already happened". Future
 * doses that no longer fit (older version, removed time, ineligible) are invalidated; a desired
 * instant with an invalidated row of the current version is re-validated rather than inserted
 * (the version/instant key counts invalidated rows). A logged dose is never invalidated. Writes
 * no change_log rows.
 */
export async function generateDoses(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  now: Date,
): Promise<void> {
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + DOSE_LOOKAHEAD_DAYS * DAY_MS);
  const eligible = new Map((await readEligiblePrescriptions(c, ownerId)).map((p) => [p.id, p]));
  // Ineligible prescriptions that still hold valid future doses need those invalidated.
  const holding = await c.all<{ prescription_id: string }>(
    `SELECT DISTINCT prescription_id FROM dose_occurrences
      WHERE owner_id = ? AND invalidated_at IS NULL AND scheduled_at_utc > ?`,
    [ownerId, nowIso],
  );
  const ids = [...new Set([...eligible.keys(), ...holding.map((r) => r.prescription_id)])].sort();

  for (const id of ids) {
    const rx = eligible.get(id);
    const version = rx?.scheduleVersion ?? 0;
    const desired = rx ? desiredInstants(rx, nowIso, until) : [];
    const wanted = new Set(desired);
    const rows = await c.all<DoseRow>(
      `SELECT d.id, d.scheduled_at_utc, d.schedule_version, d.invalidated_at,
              l.id IS NOT NULL AS logged
         FROM dose_occurrences d
         LEFT JOIN dose_logs l ON l.owner_id = d.owner_id AND l.dose_occurrence_id = d.id
        WHERE d.owner_id = ? AND d.prescription_id = ? AND d.scheduled_at_utc > ?`,
      [ownerId, id, nowIso],
    );

    // A logged dose is the owner's record of what happened: never invalidated here.
    for (const row of rows) {
      if (row.invalidated_at !== null || row.logged === 1) continue;
      if (row.schedule_version === version && wanted.has(row.scheduled_at_utc)) continue;
      await c.run('UPDATE dose_occurrences SET invalidated_at = ? WHERE owner_id = ? AND id = ?', [
        nowIso,
        ownerId,
        row.id,
      ]);
      row.invalidated_at = nowIso;
    }

    const covered = new Set(
      rows.filter((r) => r.invalidated_at === null).map((r) => r.scheduled_at_utc),
    );
    for (const instant of desired) {
      if (covered.has(instant)) continue;
      const earlier = rows.find(
        (r) => r.schedule_version === version && r.scheduled_at_utc === instant,
      );
      if (earlier) {
        await c.run(
          'UPDATE dose_occurrences SET invalidated_at = NULL WHERE owner_id = ? AND id = ?',
          [ownerId, earlier.id],
        );
        continue;
      }
      await c.run(
        `INSERT INTO dose_occurrences
           (id, owner_id, prescription_id, scheduled_at_utc, schedule_version, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [deps.newId(), ownerId, id, instant, version, nowIso],
      );
    }
  }
}

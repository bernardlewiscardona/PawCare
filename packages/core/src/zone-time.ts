import { localDate } from './local-date.js';

/** How a local wall time was turned into an instant (RM-01 daylight-saving rules). */
export type LocalTimeAdjustment = 'none' | 'shifted' | 'repeated';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}

/**
 * A formatted wall time, read as if it were UTC, to the minute. Engines differ (Hermes on the
 * phone, V8 in tests): an `h24` clock writes midnight as hour 24 of the same day, and an engine
 * that ignores `hourCycle` adds a day period. The first is read as hour 0; the second throws
 * rather than returning an instant 12 hours off.
 */
export function wallTimeFromParts(formatted: readonly Intl.DateTimeFormatPart[]): number {
  const parts: Record<string, number> = {};
  for (const p of formatted) {
    if (p.type === 'dayPeriod') throw new Error('Intl returned 12-hour time; expected 24-hour.');
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const hour = parts.hour === 24 ? 0 : parts.hour!;
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, hour, parts.minute!);
}

/** `HH:MM` of formatted parts, with the same engine handling as `wallTimeFromParts`. */
export function clockTimeFromParts(formatted: readonly Intl.DateTimeFormatPart[]): string {
  return new Date(wallTimeFromParts(formatted)).toISOString().slice(11, 16);
}

/** The local clock time (`HH:MM`, 24-hour, midnight is `00:00`) at instant `at` in `zone`. */
export function localClockTime(zone: string, at: Date): string {
  return clockTimeFromParts(formatter(zone).formatToParts(at));
}

/** The zone's wall time at instant `t`, read as if it were UTC, to the minute. */
function wallTime(zone: string, t: number): number {
  return wallTimeFromParts(formatter(zone).formatToParts(new Date(t)));
}

/** The zone's UTC offset at instant `t`, in milliseconds (whole minutes). */
function offsetAt(zone: string, t: number): number {
  return wallTime(zone, t) - Math.floor(t / MINUTE) * MINUTE;
}

/**
 * The instant at which a local date (`YYYY-MM-DD`) and time (`HH:MM`) happen in `zone`. A time
 * skipped by a clock change moves to the next valid time (`'shifted'`); a time that happens twice
 * resolves to its first instant (`'repeated'`), with the second in `later`.
 */
export function resolveLocalTime(
  date: string,
  time: string,
  zone: string,
): { instant: string; adjustment: LocalTimeAdjustment; later?: string } {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const local = Date.UTC(y!, m! - 1, d!, hh!, mm!);
  const before = offsetAt(zone, local - DAY);
  const after = offsetAt(zone, local + DAY);

  const matches = [...new Set([local - before, local - after])]
    .filter((t) => wallTime(zone, t) === local)
    .sort((a, b) => a - b);
  if (matches.length > 0) {
    const instant = new Date(matches[0]!).toISOString();
    return matches.length > 1
      ? { instant, adjustment: 'repeated', later: new Date(matches[1]!).toISOString() }
      : { instant, adjustment: 'none' };
  }

  // In a gap: the transition lies between `local - after` and `local - before`. Find the first
  // minute on the new offset; its wall time is the first valid time after the gap.
  let lo = (local - after) / MINUTE;
  let hi = (local - before) / MINUTE;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(zone, mid * MINUTE) === after) hi = mid;
    else lo = mid + 1;
  }
  return { instant: new Date(lo * MINUTE).toISOString(), adjustment: 'shifted' };
}

/** The calendar date `days` after `date` (`YYYY-MM-DD`); negative moves back. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

/** The next `time` in `zone` strictly after `now`: today's if still ahead, else tomorrow's. */
export function nextDeliveryAt(
  time: string,
  zone: string,
  now: Date,
): { instant: string; adjustment: LocalTimeAdjustment } {
  const today = localDate(zone, now);
  const next = resolveLocalTime(today, time, zone);
  if (Date.parse(next.instant) > now.getTime()) return next;
  return resolveLocalTime(addDays(today, 1), time, zone);
}

/** The instant (ISO UTC) at which the zone's next calendar day begins. */
export function nextLocalMidnight(zone: string, now: Date): string {
  return resolveLocalTime(addDays(localDate(zone, now), 1), '00:00', zone).instant;
}

/** True when the zone's UTC offset differs between 1 January and 1 July of `year`. */
export function observesDst(zone: string, year: number): boolean {
  return offsetAt(zone, Date.UTC(year, 0, 1, 12)) !== offsetAt(zone, Date.UTC(year, 6, 1, 12));
}

/**
 * True when both zones give the same UTC offset at 12:00 UTC on each of the 366 days from `from`:
 * reminders would fire at the same instants, so the zones count as one clock (aliases such as
 * `Asia/Calcutta` and `Asia/Kolkata` included).
 */
export function sameClock(a: string, b: string, from: Date): boolean {
  if (a === b) return true;
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), 12);
  for (let i = 0; i < 366; i++) {
    const t = start + i * DAY;
    if (offsetAt(a, t) !== offsetAt(b, t)) return false;
  }
  return true;
}

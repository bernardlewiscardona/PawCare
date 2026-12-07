import { isRuleError, type RuleError } from './errors.js';
import { localDate } from './local-date.js';
import { checkDate, normalizeOptionalText } from './pet-rules.js';
import { checkDeliveryTime } from './reminder-rules.js';
import { addDays, resolveLocalTime } from './zone-time.js';

/** RM-03: a reminder the owner writes for themselves. One-off, or a fixed time every day. */
export type Recurrence = 'NONE' | 'DAILY';
export const RECURRENCES: readonly Recurrence[] = ['NONE', 'DAILY'];

/** Which of the two instants to use when a local time happens twice. */
export type RepeatedChoice = 'EARLIER' | 'LATER';

/** How many dates `nextCustomTrigger` looks at: today, tomorrow and the day after. */
const NEXT_SCAN_DAYS = 3;

/** The reminder title: 1–150 trimmed code points. */
export function normalizeReminderTitle(value: string): string | RuleError {
  return normalizeOptionalText(value, 150, 'Enter a title of 1–150 characters.');
}

/**
 * The first instant (ISO UTC, milliseconds) of a reminder, strictly after `now`. A time skipped
 * by a clock change is refused; one that happens twice needs `repeated`. `repeatedTime` is the
 * choice that was used, or `null` when the time is not ambiguous.
 */
export function checkReminderStart(
  at: { date: string; time: string; repeated?: RepeatedChoice },
  zone: string,
  now: Date,
): { instant: string; repeatedTime: RepeatedChoice | null } | RuleError {
  const date = checkDate(at.date);
  if (isRuleError(date)) return date;
  const time = checkDeliveryTime(at.time);
  if (isRuleError(time)) return time;

  const future = { error: 'Choose a time in the future.' };
  const resolved = resolveLocalTime(date, time, zone);
  if (resolved.adjustment === 'shifted') {
    return {
      error:
        "This time doesn't exist on that date because the clocks changed. Choose another time.",
    };
  }
  let instant = resolved.instant;
  let repeatedTime: RepeatedChoice | null = null;
  if (resolved.adjustment === 'repeated') {
    // With no choice, only "future" if even the later of the two is past.
    if (!at.repeated) {
      if (Date.parse(resolved.later!) <= now.getTime()) return future;
      return {
        error: 'This time happens twice on that date. Choose the earlier or the later one.',
      };
    }
    repeatedTime = at.repeated;
    if (at.repeated === 'LATER') instant = resolved.later!;
  }
  if (Date.parse(instant) <= now.getTime()) return future;
  return { instant, repeatedTime };
}

export interface CustomTiming {
  startsAtLocal: string; // 'YYYY-MM-DDTHH:MM:00'
  repeatedTime: RepeatedChoice | null;
  recurrence: Recurrence;
  endsOn: string | null;
  timeZone: string;
}

export interface CustomTrigger {
  slot: string; // daily 'YYYY-MM-DD'; one-off 'YYYY-MM-DDTHH:MM'
  localDate: string;
  instant: string; // ISO UTC
  expiresAt: string | null; // daily: next date's instant, null on endsOn; one-off: null
}

/** The instant for a date: gaps shift forward, repeats take the first instant (start date: choice). */
function instantOn(t: CustomTiming, date: string, startDate: string, time: string): string {
  const resolved = resolveLocalTime(date, time, t.timeZone);
  if (date === startDate && resolved.adjustment === 'repeated' && t.repeatedTime === 'LATER') {
    return resolved.later!;
  }
  return resolved.instant;
}

/** Triggers whose local date lies in [from, to] ∩ [start date, endsOn], ascending. */
export function customTriggers(t: CustomTiming, from: string, to: string): CustomTrigger[] {
  const startDate = t.startsAtLocal.slice(0, 10);
  const time = t.startsAtLocal.slice(11, 16);

  if (t.recurrence === 'NONE') {
    if (startDate < from || startDate > to) return [];
    return [
      {
        slot: `${startDate}T${time}`,
        localDate: startDate,
        instant: instantOn(t, startDate, startDate, time),
        expiresAt: null,
      },
    ];
  }

  const last = t.endsOn !== null && t.endsOn < to ? t.endsOn : to;
  const triggers: CustomTrigger[] = [];
  for (let date = from > startDate ? from : startDate; date <= last; date = addDays(date, 1)) {
    triggers.push({
      slot: date,
      localDate: date,
      instant: instantOn(t, date, startDate, time),
      expiresAt:
        t.endsOn !== null && date >= t.endsOn
          ? null
          : instantOn(t, addDays(date, 1), startDate, time),
    });
  }
  return triggers;
}

/** The first trigger with instant > now whose slot is not in `done`; null if none is left. */
export function nextCustomTrigger(
  t: CustomTiming,
  now: Date,
  done: ReadonlySet<string>,
): CustomTrigger | null {
  const startDate = t.startsAtLocal.slice(0, 10);
  const today = localDate(t.timeZone, now);
  const from = today > startDate ? today : startDate;
  const candidates = customTriggers(t, from, addDays(from, NEXT_SCAN_DAYS - 1));
  return candidates.find((c) => Date.parse(c.instant) > now.getTime() && !done.has(c.slot)) ?? null;
}

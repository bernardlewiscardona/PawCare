import { isRuleError, type RuleError } from './errors.js';
import { checkDate, normalizeOptionalText } from './pet-rules.js';
import { checkDeliveryTime } from './reminder-rules.js';
import { resolveLocalTime } from './zone-time.js';

/**
 * VC-02: an owner-entered prescription, transcribed and never calculated. Only fixed daily times
 * are a schedule PawCare understands; As needed and Manual (tapers, alternate days) have none.
 */
export type ScheduleMode = 'FIXED_DAILY' | 'AS_NEEDED' | 'MANUAL';
export const SCHEDULE_MODES: readonly ScheduleMode[] = ['FIXED_DAILY', 'AS_NEEDED', 'MANUAL'];
export const MAX_DAILY_TIMES = 24;

/** Planned / Active / Ended from the dates, or Stopped when the owner stopped it (VC-03). */
export type PrescriptionLifecycle = 'PLANNED' | 'ACTIVE' | 'ENDED' | 'STOPPED';

/** What the owner did with a scheduled dose (VC-03). Never inferred, never cleared. */
export type DoseLogStatus = 'TAKEN' | 'SKIPPED';
export const DOSE_LOG_STATUSES: readonly DoseLogStatus[] = ['TAKEN', 'SKIPPED'];

/** Medication name (and strength) as the owner wrote it: 1–150 trimmed code points. */
export function normalizeMedicationName(value: string): string | RuleError {
  return normalizeOptionalText(value, 150, 'Enter a medication name of 1–150 characters.');
}

/** The vet's dose instructions as text: 1–2,000 code points; inner line breaks kept. */
export function normalizeDoseInstructions(value: string): string | RuleError {
  return normalizeOptionalText(
    value,
    2000,
    'Enter the dose instructions from your vet (up to 2,000 characters).',
  );
}

/** Prescriber: up to 150 code points; blank is stored as `null`. */
export function normalizePrescriberName(value: string): string | null | RuleError {
  return value.trim() === ''
    ? null
    : normalizeOptionalText(value, 150, 'Enter a prescriber of up to 150 characters.');
}

/** A real date from 1900, past or future (a treatment under way, or one that starts later). */
export function checkStartDate(value: string): string | RuleError {
  return checkDate(value);
}

/** A real date, not before `startsOn` (equal is a one-day prescription). Inclusive. */
export function checkEndDate(value: string, startsOn: string): string | RuleError {
  const date = checkDate(value);
  if (isRuleError(date)) return date;
  return date >= startsOn ? date : { error: "The end date can't be before the start date." };
}

/**
 * The daily `HH:MM` times, returned ascending. A daily schedule needs 1–24 distinct times; As
 * needed and Manual take none (they are never turned into daily doses).
 */
export function checkDailyTimes(
  mode: ScheduleMode,
  times: readonly string[],
): string[] | RuleError {
  if (mode !== 'FIXED_DAILY') {
    return times.length === 0 ? [] : { error: 'Only a daily schedule has dose times.' };
  }
  for (const time of times) {
    const checked = checkDeliveryTime(time);
    if (isRuleError(checked)) return checked;
  }
  if (times.length === 0) return { error: 'Add at least one dose time for a daily schedule.' };
  if (new Set(times).size !== times.length) return { error: 'Each dose time can be used once.' };
  if (times.length > MAX_DAILY_TIMES) return { error: 'Add up to 24 dose times.' };
  return [...times].sort();
}

/** A dose note: up to 500 trimmed code points; blank is stored as `null`. */
export function normalizeDoseNote(value: string): string | null | RuleError {
  return value.trim() === ''
    ? null
    : normalizeOptionalText(value, 500, 'Enter a note of up to 500 characters.');
}

/** When the owner stopped the prescription: a local date and time in its zone. */
export type StopTimeInput = { date: string; time: string; repeated?: 'EARLIER' | 'LATER' };

/**
 * The stop instant (ISO UTC, milliseconds). Not before the treatment began (00:00 on `startsOn`
 * in `zone`) and not after `now`. A time skipped by a clock change is refused; one that happens
 * twice needs `repeated`.
 */
export function checkStopTime(
  at: StopTimeInput,
  zone: string,
  startsOn: string,
  now: Date,
): string | RuleError {
  const date = checkDate(at.date);
  if (isRuleError(date)) return date;
  const time = checkDeliveryTime(at.time);
  if (isRuleError(time)) return time;

  const resolved = resolveLocalTime(date, time, zone);
  if (resolved.adjustment === 'shifted') {
    return {
      error:
        "This time doesn't exist on that date because the clocks changed. Choose another time.",
    };
  }
  let instant = resolved.instant;
  if (resolved.adjustment === 'repeated') {
    // Even the earlier of the two times is ahead: no choice can make it valid.
    if (Date.parse(instant) > now.getTime())
      return { error: "The stop time can't be in the future." };
    if (!at.repeated) {
      return {
        error: 'This time happens twice on that date. Choose the earlier or the later one.',
      };
    }
    if (at.repeated === 'LATER') instant = resolved.later!;
  }

  const ms = Date.parse(instant);
  if (ms > now.getTime()) return { error: "The stop time can't be in the future." };
  if (ms < Date.parse(resolveLocalTime(startsOn, '00:00', zone).instant)) {
    return { error: "The stop time can't be before the treatment started." };
  }
  return instant;
}

/** `today` is the local date in the prescription's zone; the end date is inclusive. */
export function prescriptionLifecycle(
  dates: { startsOn: string; endsOn: string | null; stoppedAt?: string | null },
  today: string,
): PrescriptionLifecycle {
  if (dates.stoppedAt) return 'STOPPED';
  if (dates.startsOn > today) return 'PLANNED';
  if (dates.endsOn !== null && dates.endsOn < today) return 'ENDED';
  return 'ACTIVE';
}

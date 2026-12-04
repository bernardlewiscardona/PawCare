import { isRuleError, type RuleError } from './errors.js';
import { checkDate, normalizeOptionalText } from './pet-rules.js';
import { checkDeliveryTime } from './reminder-rules.js';

/**
 * VC-02: an owner-entered prescription, transcribed and never calculated. Only fixed daily times
 * are a schedule PawCare understands; As needed and Manual (tapers, alternate days) have none.
 */
export type ScheduleMode = 'FIXED_DAILY' | 'AS_NEEDED' | 'MANUAL';
export const SCHEDULE_MODES: readonly ScheduleMode[] = ['FIXED_DAILY', 'AS_NEEDED', 'MANUAL'];
export const MAX_DAILY_TIMES = 24;

/** Planned / Active / Ended, derived from the dates (never stored). VC-03 adds Stopped. */
export type PrescriptionLifecycle = 'PLANNED' | 'ACTIVE' | 'ENDED';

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

/** `today` is the local date in the prescription's zone; the end date is inclusive. */
export function prescriptionLifecycle(
  dates: { startsOn: string; endsOn: string | null },
  today: string,
): PrescriptionLifecycle {
  if (dates.startsOn > today) return 'PLANNED';
  if (dates.endsOn !== null && dates.endsOn < today) return 'ENDED';
  return 'ACTIVE';
}

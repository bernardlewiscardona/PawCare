import { checkReminderStart, type RepeatedChoice } from './custom-reminder-rules.js';
import { isRuleError, type RuleError } from './errors.js';
import { localDate } from './local-date.js';
import { checkDate, normalizeOptionalText } from './pet-rules.js';
import { localClockTime } from './zone-time.js';

/** AP-01: an owner-entered visit in the diary. PawCare never books or confirms it. */

/** Shown after a save, verbatim (AP-01). Never a booking confirmation or reference. */
export const APPOINTMENT_SAVED_MESSAGE =
  'Saved to your diary. Arrange or confirm this visit directly with your clinic';

/** Shown on the edit form and after an edit, verbatim (AP-03). The clinic isn't told. */
export const APPOINTMENT_UPDATED_MESSAGE =
  'This updates your diary only. Contact your clinic to arrange the change.';

/** Shown on the Cancel confirmation, verbatim (AP-04). The clinic isn't told. */
export const APPOINTMENT_CANCELED_MESSAGE =
  'This cancels the diary entry only. Contact your clinic separately';

/** The longest visit, in minutes. */
export const APPOINTMENT_MAX_MINUTES = 480;

const MINUTE = 60_000;

/** Optional text: blank becomes `null`; otherwise 1–max trimmed code points. */
function optionalText(value: string, max: number, error: string): string | null | RuleError {
  return value.trim() === '' ? null : normalizeOptionalText(value, max, error);
}

/** AP-04: the optional reason for canceling. Missing or blank → `null`; else 1–500 code points. */
export function normalizeCancelReason(value: string | null | undefined): string | null | RuleError {
  if (value === null || value === undefined) return null;
  return optionalText(value, 500, 'Enter a reason of up to 500 characters.');
}

/** The title or reason: 1–150 trimmed code points. */
export function normalizeAppointmentTitle(value: string): string | RuleError {
  return normalizeOptionalText(value, 150, 'Enter a title of 1–150 characters.');
}

/** The owner-entered clinic or provider name: 1–150 trimmed code points. */
export function normalizeAppointmentProvider(value: string): string | RuleError {
  return normalizeOptionalText(value, 150, 'Enter a clinic or provider name of 1–150 characters.');
}

/** Plain-text contact details, not a provider account: up to 200; blank is `null`. */
export function normalizeProviderContact(value: string): string | null | RuleError {
  return optionalText(value, 200, 'Keep contact details to 200 characters.');
}

/** Up to 500; blank is `null`. */
export function normalizeAppointmentLocation(value: string): string | null | RuleError {
  return optionalText(value, 500, 'Keep the location to 500 characters.');
}

/** Up to 2,000; blank is `null`. */
export function normalizeAppointmentNotes(value: string): string | null | RuleError {
  return optionalText(value, 2000, 'Keep notes to 2,000 characters.');
}

/** A whole number of minutes, 1–480. */
export function checkDurationMinutes(value: number): number | RuleError {
  return Number.isInteger(value) && value >= 1 && value <= APPOINTMENT_MAX_MINUTES
    ? value
    : { error: 'Enter a length of 1–480 minutes.' };
}

/** The start date: a real date that is today or later in the visit's `zone`. */
export function checkAppointmentDate(value: string, zone: string, now: Date): string | RuleError {
  const date = checkDate(value);
  if (isRuleError(date)) return date;
  return date < localDate(zone, now) ? { error: 'Choose today or a later date.' } : date;
}

/**
 * The visit's UTC start and end. The local date and time are in `zone`, the zone the owner
 * entered: a time skipped by a clock change is refused, one that happens twice needs `repeated`,
 * and the start must be after `now`. The end is the duration in real minutes after the start.
 */
export function appointmentInterval(
  at: { date: string; time: string; repeated?: RepeatedChoice },
  durationMinutes: number,
  zone: string,
  now: Date,
): { startsAt: string; endsAt: string } | RuleError {
  const duration = checkDurationMinutes(durationMinutes);
  if (isRuleError(duration)) return duration;
  const start = checkReminderStart(at, zone, now);
  if (isRuleError(start)) return start;
  return {
    startsAt: start.instant,
    endsAt: new Date(Date.parse(start.instant) + duration * MINUTE).toISOString(),
  };
}

/** Half-open intervals: a visit ending as another starts doesn't overlap it. */
export function intervalsOverlap(
  a: { startsAt: string; endsAt: string },
  b: { startsAt: string; endsAt: string },
): boolean {
  return (
    Date.parse(a.startsAt) < Date.parse(b.endsAt) && Date.parse(b.startsAt) < Date.parse(a.endsAt)
  );
}

/** The local date (`YYYY-MM-DD`) and time (`HH:MM`) of an instant in `zone`. */
export function localParts(instant: string, zone: string): { date: string; time: string } {
  const at = new Date(instant);
  return { date: localDate(zone, at), time: localClockTime(zone, at) };
}

/** The "Save anyway?" text naming an overlapping visit, in that visit's own zone. */
export function overlapWarning(other: {
  title: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
}): string {
  const start = localParts(other.startsAt, other.timeZone);
  const end = localParts(other.endsAt, other.timeZone);
  return `This overlaps "${other.title}" on ${start.date}, ${start.time}–${end.time} (${other.timeZone}). Save anyway?`;
}

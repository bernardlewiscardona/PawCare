import type { RuleError } from './errors.js';

/** RM-01: the only reminder timings v1 offers (decision "Reminder defaults", 3 Dec 2026). */
export const APPOINTMENT_LEAD_MINUTES = [1440, 60] as const;
export const VACCINE_LEAD_DAYS = [7, 1] as const;
export const DEFAULT_APPOINTMENT_LEAD_MINUTES = 1440;
export const DEFAULT_VACCINE_LEAD_DAYS = 7;
/** Owner-local time of day for date-only reminders (vaccines, supplies). */
export const DEFAULT_DATE_ONLY_DELIVERY_TIME = '09:00';

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Visit reminder lead in minutes: 24 hours or 1 hour before. */
export function checkAppointmentLead(value: number): 60 | 1440 | RuleError {
  return value === 1440 || value === 60 ? value : { error: 'Choose 24 hours or 1 hour before.' };
}

/** Vaccine reminder lead in days: 7 days or 1 day before the due date. */
export function checkVaccineLead(value: number): 1 | 7 | RuleError {
  return value === 7 || value === 1 ? value : { error: 'Choose 7 days or 1 day before.' };
}

/** A time of day as `HH:MM`, 00:00–23:59, two digits each. */
export function checkDeliveryTime(value: string): string | RuleError {
  return TIME_PATTERN.test(value) ? value : { error: 'Enter a time between 00:00 and 23:59.' };
}

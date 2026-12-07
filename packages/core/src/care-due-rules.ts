import { addDays } from './zone-time.js';

/** VC-04: vaccines due within this many days after today are listed as upcoming. */
export const CARE_DUE_WINDOW_DAYS = 30;

/** The Care Due group a vaccine falls into; `null` when it is beyond the window. */
export type CareDueGroup = 'OVERDUE' | 'TODAY' | 'UPCOMING';

/**
 * Groups a vaccine's documented due date (YYYY-MM-DD) against the owner's local `today`. Past dates
 * are overdue; today is today; the next 30 days are upcoming. PawCare never infers a due date.
 */
export function vaccineDueGroup(dueOn: string, today: string): CareDueGroup | null {
  if (dueOn < today) return 'OVERDUE';
  if (dueOn === today) return 'TODAY';
  return dueOn <= addDays(today, CARE_DUE_WINDOW_DAYS) ? 'UPCOMING' : null;
}

/** A dose is overdue once its scheduled instant (ISO UTC) has passed; it is not overdue at that instant. */
export function isDoseOverdue(scheduledAt: string, now: Date): boolean {
  return Date.parse(scheduledAt) < now.getTime();
}

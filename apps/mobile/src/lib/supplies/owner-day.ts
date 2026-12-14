import { nextLocalMidnight } from '@pawcare/core';

/**
 * Milliseconds until the owner's next local midnight, when expiry status changes without a
 * write; `null` when the zone can't be read (re-reads then come only from writes and foreground).
 */
export function nextOwnerDayChange(zone: string, now: Date): number | null {
  try {
    return Date.parse(nextLocalMidnight(zone, now)) - now.getTime();
  } catch {
    return null;
  }
}

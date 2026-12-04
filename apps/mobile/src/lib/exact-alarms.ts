// RM-02-RX: Android's exact-alarm permission, so dose reminders arrive at their time. Plain logic;
// the Expo calls live in `notifications-expo.ts`. Once allowed, Expo schedules every reminder with
// `setExactAndAllowWhileIdle` (its default `bestEffort` delivery); alarm-clock mode is not used.
import type { PushState } from './notifications';

export interface ExactAlarmOs {
  /** Always true on iOS and below Android 12. */
  granted: boolean;
  /** False when the app can't open the setting (the permission isn't declared). */
  canAskAgain: boolean;
}

export interface ExactAlarmPermission {
  read(): Promise<ExactAlarmOs>;
  /** Opens the phone's "Alarms & reminders" setting; resolves when the owner returns. */
  request(): Promise<ExactAlarmOs>;
}

/**
 * What the screens show (`RM-02-RX-APP`): `not-needed` without push on or a daily schedule;
 * `can-allow` → offer to open the setting; `unavailable` → nothing to offer. Reminders still work
 * without it, possibly a few minutes late.
 */
export type ExactAlarmState = 'not-needed' | 'allowed' | 'can-allow' | 'unavailable';

export function exactAlarmState(
  push: PushState,
  os: ExactAlarmOs,
  hasDailySchedule: boolean,
): ExactAlarmState {
  if (push !== 'on' || !hasDailySchedule) return 'not-needed';
  if (os.granted) return 'allowed';
  return os.canAskAgain ? 'can-allow' : 'unavailable';
}

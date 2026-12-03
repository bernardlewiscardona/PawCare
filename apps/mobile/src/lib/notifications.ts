// RM-01: the phone's notification permission. Release 1 schedules notifications on the phone
// (decision 3 Dec 2026): "push on" means "alert me on this phone". This file is plain logic; the
// Expo calls live in `notifications-expo.ts`, so tests never load native code.
import type { ReminderPreferences } from '../data';

export interface OsPermission {
  status: 'undetermined' | 'granted' | 'denied';
  /** False once the phone stops showing the prompt (the owner must use the phone's settings). */
  canAskAgain: boolean;
}

export interface NotificationPermissions {
  read(): Promise<OsPermission>;
  /** Shows the OS prompt when the phone still allows it. */
  request(): Promise<OsPermission>;
  openSettings(): Promise<void>;
}

/**
 * What the screens show when the owner chose on but the phone doesn't allow it yet:
 * `needs-permission` → call `requestPushPermission` (the phone can still ask, e.g. after Android
 * reset an unused app's permissions); `blocked` → only the phone's settings can allow it.
 */
export type PushState = 'on' | 'off' | 'needs-permission' | 'blocked';

export function pushState(
  prefs: Pick<ReminderPreferences, 'pushEnabled'>,
  os: OsPermission,
): PushState {
  if (!prefs.pushEnabled) return 'off';
  if (os.status === 'granted') return 'on';
  return os.canAskAgain ? 'needs-permission' : 'blocked';
}

/**
 * Settles the OS permission only and saves nothing: the screen saves `pushEnabled` through
 * `reminderPreferences.update` (the settings screen with its other fields on Save). In-app
 * reminders work whatever the answer.
 */
export async function requestPushPermission(
  permissions: NotificationPermissions,
): Promise<{ granted: true } | { granted: false; canOpenSettings: true }> {
  let os = await permissions.read();
  if (os.status !== 'granted' && os.canAskAgain) os = await permissions.request();
  return os.status === 'granted' ? { granted: true } : { granted: false, canOpenSettings: true };
}

/** The phone's IANA time zone, for `reminderPreferences.zonePrompt`. */
export function phoneTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

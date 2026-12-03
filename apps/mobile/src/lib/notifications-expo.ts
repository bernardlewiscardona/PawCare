// RM-01: the Expo side of `notifications.ts`. Kept apart so Vitest never loads native modules.
import * as Linking from 'expo-linking';
import {
  AndroidImportance,
  getPermissionsAsync,
  requestPermissionsAsync,
  setNotificationChannelAsync,
  type NotificationPermissionsStatus,
} from 'expo-notifications';
import { Platform } from 'react-native';
import type { NotificationPermissions, OsPermission } from './notifications';

/** One generic channel: lock-screen text and channel names never carry health details. */
const CHANNEL_ID = 'reminders';
const CHANNEL_NAME = 'Reminders';

function toOsPermission(response: NotificationPermissionsStatus): OsPermission {
  return { status: response.status as OsPermission['status'], canAskAgain: response.canAskAgain };
}

/** Android 13+ shows the permission prompt only once the app has a notification channel. */
async function ensureChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await setNotificationChannelAsync(CHANNEL_ID, {
    name: CHANNEL_NAME,
    importance: AndroidImportance.DEFAULT,
  });
}

export function createExpoNotificationPermissions(): NotificationPermissions {
  return {
    async read() {
      await ensureChannel();
      return toOsPermission(await getPermissionsAsync());
    },
    async request() {
      await ensureChannel();
      return toOsPermission(await requestPermissionsAsync());
    },
    openSettings: () => Linking.openSettings(),
  };
}

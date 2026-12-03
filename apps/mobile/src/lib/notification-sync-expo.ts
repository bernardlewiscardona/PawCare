// RM-02: the Expo side of `notification-sync.ts`. Kept apart so Vitest never loads native modules.
import {
  SchedulableTriggerInputTypes,
  cancelScheduledNotificationAsync,
  getAllScheduledNotificationsAsync,
  scheduleNotificationAsync,
  setNotificationHandler,
} from 'expo-notifications';
import type { NotificationScheduler } from './notification-sync';

const PREFIX = 'reminder:';
/** Same generic channel RM-01 creates in `notifications-expo.ts`. */
const CHANNEL_ID = 'reminders';

export function createExpoNotificationScheduler(): NotificationScheduler {
  return {
    async scheduledIds() {
      const all = await getAllScheduledNotificationsAsync();
      return all
        .map((n) => n.identifier)
        .filter((id) => id.startsWith(PREFIX))
        .map((id) => id.slice(PREFIX.length));
    },
    async schedule(occurrenceId, at) {
      await scheduleNotificationAsync({
        identifier: `${PREFIX}${occurrenceId}`,
        // Lock-screen text is generic: no pet names or health details.
        content: { title: 'PawCare', body: 'You have a PawCare reminder', data: { occurrenceId } },
        trigger: { type: SchedulableTriggerInputTypes.DATE, date: at, channelId: CHANNEL_ID },
      });
    },
    async cancel(occurrenceId) {
      await cancelScheduledNotificationAsync(`${PREFIX}${occurrenceId}`);
    },
  };
}

/** Shows reminders that arrive while the app is open. */
export function installForegroundBanner(): void {
  setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
}

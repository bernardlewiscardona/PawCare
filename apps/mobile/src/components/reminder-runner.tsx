import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useData } from '@/data';
import {
  createExpoExactAlarmPermission,
  createExpoNotificationPermissions,
} from '@/lib/notifications-expo';
import {
  createExpoNotificationScheduler,
  installForegroundBanner,
} from '@/lib/notification-sync-expo';
import { createReminderRunner } from '@/lib/reminder-runner';

/** Keeps reminders and the phone's scheduled notifications current. Renders nothing. */
export function ReminderRunner() {
  const data = useData();
  useEffect(() => {
    installForegroundBanner();
  }, []);
  useEffect(() => {
    const runner = createReminderRunner({
      data,
      permissions: createExpoNotificationPermissions(),
      exactAlarms: createExpoExactAlarmPermission(),
      scheduler: createExpoNotificationScheduler(),
      appState: {
        current: () => (AppState.currentState === 'active' ? 'active' : 'background'),
        subscribe: (cb) => {
          const sub = AppState.addEventListener('change', (s) =>
            cb(s === 'active' ? 'active' : 'background'),
          );
          return () => sub.remove();
        },
      },
      timers: {
        set: (cb, ms) => setTimeout(cb, ms),
        clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      },
      now: () => new Date(),
      log: (step, error) =>
        console.warn(
          '[reminders] run failed at',
          step,
          error instanceof Error ? error.name : 'unknown',
        ),
    });
    return runner.start();
  }, [data]);
  return null;
}

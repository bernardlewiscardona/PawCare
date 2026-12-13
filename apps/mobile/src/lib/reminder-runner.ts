// RM-02: keeps reminders reconciled and the phone's scheduled notifications in step.
// Plain logic (no expo-* or react-native); the component in `components/reminder-runner.tsx` wires it.
import { nextLocalMidnight } from '@pawcare/core';
import type { PawCareData, TableName } from '../data';
import type { ExactAlarmPermission } from './exact-alarms';
import { pushState, type NotificationPermissions } from './notifications';
import { syncNotifications, type NotificationScheduler } from './notification-sync';

/** Writes to these tables can change which reminders exist or when they fire. */
export const WATCHED_TABLES: readonly TableName[] = [
  'vaccine_due_items',
  'vaccinations',
  'care_records',
  'pets',
  'owners',
  'reminder_preferences',
  'prescriptions',
  'prescription_times',
  'dose_logs',
  'custom_reminders',
  'appointments',
  // RM-02-IN: every inventory write declares it and the pass doesn't (the pass writes
  // `inventory_alerts`, which is therefore not watched).
  'inventory_items',
];

export interface RunnerDeps {
  data: Pick<PawCareData, 'reminders' | 'reminderPreferences' | 'owner' | 'subscribe'>;
  permissions: NotificationPermissions;
  /** RM-02-RX: Android's exact-alarm permission; when it changes, every alarm is set again. */
  exactAlarms: Pick<ExactAlarmPermission, 'read'>;
  scheduler: NotificationScheduler;
  appState: {
    current(): 'active' | 'background';
    subscribe(cb: (s: 'active' | 'background') => void): () => void;
  };
  timers: { set(cb: () => void, ms: number): unknown; clear(handle: unknown): void };
  now(): Date;
  /** Receives the failed step and the raw error; callers must log the error's name only. */
  log(step: 'reconcile' | 'sync', error: unknown): void;
}

const MIN_WAIT_MS = 1000;

export function createReminderRunner(deps: RunnerDeps): {
  start(): () => void;
  run(): Promise<void>;
} {
  const { data, permissions, scheduler, appState, timers } = deps;
  let inflight: Promise<void> | null = null;
  let queued = false;
  let stopped = false;
  let timer: { handle: unknown } | null = null;
  /** The exact-alarm permission at the last successful sync; null until the first after start. */
  let lastExact: boolean | null = null;

  const disarm = () => {
    if (timer) timers.clear(timer.handle);
    timer = null;
  };

  async function arm(): Promise<void> {
    disarm();
    if (stopped || appState.current() !== 'active') return;
    const now = deps.now().getTime();
    let at: number | null = null;
    try {
      const next = (await data.reminders.upcoming(1))[0];
      if (next) at = Date.parse(next.triggerAt);
    } catch {
      // No next trigger known; the midnight part and later triggers still apply.
    }
    try {
      const { timeZone } = await data.owner.get();
      const midnight = Date.parse(nextLocalMidnight(timeZone, deps.now()));
      at = at === null ? midnight : Math.min(at, midnight);
    } catch {
      // Zone unreadable: skip the midnight part.
    }
    // A trigger may have stopped or backgrounded the runner while we read.
    if (at === null || stopped || appState.current() !== 'active') return;
    disarm();
    const handle = timers.set(() => void run(), Math.max(MIN_WAIT_MS, at - now));
    timer = { handle };
  }

  async function once(): Promise<void> {
    try {
      await data.reminders.reconcile();
    } catch (error) {
      deps.log('reconcile', error);
    }
    let exact = false;
    try {
      exact = (await deps.exactAlarms.read()).granted;
    } catch {
      // Unreadable: treat as not allowed; alarms are set again when it reads differently.
    }
    try {
      const state = pushState(await data.reminderPreferences.get(), await permissions.read());
      await syncNotifications({
        reminders: data.reminders,
        scheduler,
        pushState: state,
        // The first sync after start, and any change of the exact-alarm permission, sets every
        // alarm again: alarms set before it was allowed stay inexact, and revoking it cancels
        // every exact alarm and restarts the app while Expo still lists them as scheduled.
        rescheduleAll: lastExact !== exact,
      });
      lastExact = exact;
    } catch (error) {
      deps.log('sync', error);
    }
    await arm();
  }

  function run(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (inflight) {
      queued = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        do {
          queued = false;
          await once();
        } while (queued && !stopped);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function start(): () => void {
    stopped = false;
    lastExact = null;
    const offData = data.subscribe((tables) => {
      // An inbox action writes `reminder_occurrences` without `reminder_schedules`; the reconcile
      // pass always declares `reminder_schedules`, so its own writes don't start another run.
      const inboxWrite = tables.has('reminder_occurrences') && !tables.has('reminder_schedules');
      if (inboxWrite || WATCHED_TABLES.some((t) => tables.has(t))) void run();
    });
    const offApp = appState.subscribe((s) => {
      if (s === 'active') void run();
      else disarm();
    });
    void run();
    return () => {
      stopped = true;
      offData();
      offApp();
      disarm();
    };
  }

  return { start, run };
}

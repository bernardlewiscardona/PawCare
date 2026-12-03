// RM-02: keeps the phone's OS-scheduled notifications equal to the nearest pending reminders.
// Plain logic; the Expo calls live in `notification-sync-expo.ts`, so tests never load native code.
import type { RemindersRepository } from '../data/reminders/reminders-repository';
import type { PushState } from './notifications';

/** The phone keeps only this many scheduled notifications (the nearest ones). */
export const SYNC_WINDOW = 50;

export interface NotificationScheduler {
  /** Occurrence ids we scheduled (prefix stripped). */
  scheduledIds(): Promise<string[]>;
  schedule(occurrenceId: string, at: Date): Promise<void>;
  cancel(occurrenceId: string): Promise<void>;
}

export interface SyncResult {
  scheduled: number;
  canceled: number;
  failed: number;
}

/**
 * Makes the scheduled set equal the next `SYNC_WINDOW` pending reminders when push is `on`, and
 * empty otherwise. One failing item never stops the rest; the next sync retries it. Rejects if
 * `scheduledIds`, `upcoming`, `clearHandoffs` or `recordHandoffs` throw (the runner catches and logs).
 */
export async function syncNotifications(deps: {
  reminders: Pick<RemindersRepository, 'upcoming' | 'recordHandoffs' | 'clearHandoffs'>;
  scheduler: NotificationScheduler;
  pushState: PushState;
}): Promise<SyncResult> {
  const { reminders, scheduler, pushState } = deps;
  const result: SyncResult = { scheduled: 0, canceled: 0, failed: 0 };
  const wanted = pushState === 'on' ? await reminders.upcoming(SYNC_WINDOW) : [];
  const wantedIds = new Set(wanted.map((w) => w.occurrenceId));
  const current = new Set(await scheduler.scheduledIds());

  // Clear handoffs first: a missing handoff is the benign direction if cancel then fails.
  const unwanted = [...current].filter((id) => !wantedIds.has(id));
  if (unwanted.length > 0) await reminders.clearHandoffs(unwanted);
  for (const id of unwanted) {
    try {
      await scheduler.cancel(id);
      result.canceled += 1;
    } catch {
      result.failed += 1;
    }
  }

  // Every wanted id the phone holds (already or now) gets a handoff; recording is idempotent, so
  // a handoff lost between `schedule` and `recordHandoffs` is healed on the next sync.
  const handedOff: string[] = [];
  for (const item of wanted) {
    if (current.has(item.occurrenceId)) {
      handedOff.push(item.occurrenceId);
      continue;
    }
    try {
      await scheduler.schedule(item.occurrenceId, new Date(item.triggerAt));
      handedOff.push(item.occurrenceId);
      result.scheduled += 1;
    } catch {
      result.failed += 1;
    }
  }
  if (handedOff.length > 0) await reminders.recordHandoffs(handedOff);
  return result;
}

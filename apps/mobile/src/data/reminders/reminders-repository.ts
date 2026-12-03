import type { Database } from '../database';
import type { DataDeps } from '../deps';
import type { ReconcileResult } from '../types';
import { reconcile } from './reconcile';
import type { SourceAdapter } from './source';
import { vaccineSource } from './vaccine-source';

export interface RemindersRepository {
  reconcile(): Promise<ReconcileResult>;
}

export function createRemindersRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
  adapters: readonly SourceAdapter[] = [vaccineSource],
): RemindersRepository {
  return {
    reconcile: () =>
      db.write(['reminder_schedules', 'reminder_occurrences', 'notification_handoffs'], (c) =>
        reconcile(c, deps, ownerId, adapters),
      ),
  };
}

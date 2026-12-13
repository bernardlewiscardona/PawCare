import type { Database } from '../database';
import { migration0001 } from './0001-owner-and-pets';
import { migration0002 } from './0002-pet-selection';
import { migration0003 } from './0003-care-records';
import { migration0004 } from './0004-vaccinations';
import { migration0005 } from './0005-reminder-preferences';
import { migration0006 } from './0006-reminders';
import { migration0007 } from './0007-prescriptions';
import { migration0008 } from './0008-dose-occurrences';
import { migration0009 } from './0009-dose-logs';
import { migration0010 } from './0010-custom-reminders';
import { migration0011 } from './0011-reminder-inbox';
import { migration0012 } from './0012-appointments';
import { migration0013 } from './0013-medical-event-appointment';
import { migration0014 } from './0014-attachments';
import { migration0015 } from './0015-inventory';
import { migration0016 } from './0016-prescription-supply-index';
import { migration0017 } from './0017-inventory-alerts';
import { migration0018 } from './0018-inventory-reminder-link';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  migration0001,
  migration0002,
  migration0003,
  migration0004,
  migration0005,
  migration0006,
  migration0007,
  migration0008,
  migration0009,
  migration0010,
  migration0011,
  migration0012,
  migration0013,
  migration0014,
  migration0015,
  migration0016,
  migration0017,
  migration0018,
];
export const LATEST_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export class MigrationTooNewError extends Error {
  constructor() {
    super('This data was written by a newer version of the app.');
    this.name = 'MigrationTooNewError';
  }
}

export async function migrate(db: Database): Promise<{ from: number; to: number }> {
  const row = await db.read((c) => c.get<{ user_version: number }>('PRAGMA user_version'));
  const from = row?.user_version ?? 0;
  if (from > LATEST_VERSION) throw new MigrationTooNewError();
  for (const m of MIGRATIONS) {
    if (m.version <= from) continue;
    await db.write([], async (c) => {
      await c.exec(m.sql);
      // PRAGMA takes no bound parameters; `version` is a trusted integer constant.
      await c.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
  return { from, to: LATEST_VERSION };
}

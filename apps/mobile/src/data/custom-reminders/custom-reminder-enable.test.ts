import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, REQUIRED, VERSION } from '../shape';
import { createRemindersRepository } from '../reminders/reminders-repository';
import { openReadyTestData } from '../testing/test-data';
import type { CreateCustomReminderInput } from '../types';
import { createCustomReminderRepository } from './custom-reminder-repository';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

const fieldsOf = (e: DataError) => (e.details as { fields: Record<string, string[]> }).fields;
const STALE = 'This reminder was changed elsewhere. Review the latest version and try again.';
// The owner is in Asia/Manila (UTC+8): 2026-12-08T00:00Z is 08:00 local on 8 Dec.
const NOW = new Date('2026-12-08T00:00:00Z');

interface OccurrenceRow {
  schedule_version: number;
  occurrence_key: string;
  trigger_at_utc: string;
  state: string;
}
interface ScheduleRow {
  schedule_version: number;
  suppressed_by_archive: number;
  version: number;
}

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const clock = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  const at = (iso: string) => createCustomReminderRepository(data.db, clock(iso), data.ownerId);
  const pass = (iso: string) => createRemindersRepository(data.db, clock(iso), data.ownerId);
  const create = (input: Omit<CreateCustomReminderInput, 'petId' | 'title'>) =>
    data.customReminders.create({ petId: pet.id, title: 'Buy food', ...input });
  const occurrences = () =>
    data.db.read((c) =>
      c.all<OccurrenceRow>(
        `SELECT schedule_version, occurrence_key, trigger_at_utc, state FROM reminder_occurrences
         ORDER BY schedule_version, occurrence_key`,
      ),
    );
  const schedule = () =>
    data.db.read((c) =>
      c.get<ScheduleRow>(
        'SELECT schedule_version, suppressed_by_archive, version FROM reminder_schedules',
      ),
    );
  const logs = () =>
    data.db.read((c) =>
      c.all<{ action: string; fields: string; entity_type: string }>(
        `SELECT action, fields, entity_type FROM change_log
          WHERE entity_type = 'custom_reminder' ORDER BY rowid`,
      ),
    );
  const setArchived = (iso: string | null) =>
    data.db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [iso, pet.id]),
    );
  return { ...data, pet, at, pass, create, occurrences, schedule, logs, setArchived };
}

const snapshot = (db: Database) =>
  db.read(async (c) => ({
    reminders: await c.all('SELECT * FROM custom_reminders ORDER BY id'),
    schedules: await c.all('SELECT * FROM reminder_schedules ORDER BY id'),
    occurrences: await c.all('SELECT * FROM reminder_occurrences ORDER BY id'),
    logs: (await c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'))!.n,
  }));

describe('custom reminders: disable and enable', () => {
  it('disables and enables', async () => {
    const { customReminders: reminders, create, pass, at, occurrences, logs } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    await pass(NOW.toISOString()).reconcile();
    expect((await occurrences()).every((o) => o.state === 'PENDING')).toBe(true);

    const off = await reminders.setEnabled({ id: r.id, version: 1, enabled: false });
    expect(off).toMatchObject({
      enabled: false,
      status: 'DISABLED',
      offReason: 'OWNER',
      nextTriggerAt: null,
      version: 2,
    });
    await pass(NOW.toISOString()).reconcile();
    expect((await occurrences()).every((o) => o.state === 'CANCELED')).toBe(true);

    // Two days later: nothing in between is back-filled.
    const later = '2026-12-10T00:00:00.000Z'; // 08:00 on 10 Dec
    const on = await at(later).setEnabled({ id: r.id, version: 2, enabled: true });
    expect(on).toMatchObject({ enabled: true, status: 'ACTIVE', offReason: null, version: 3 });
    await pass(later).reconcile();
    const v2 = (await occurrences()).filter((o) => o.schedule_version === 2);
    expect(v2.map((o) => o.occurrence_key)).toEqual(
      Array.from(
        { length: 14 },
        (_, i) => `custom:${r.id}:2026-12-${String(10 + i).padStart(2, '0')}`,
      ),
    );
    expect(v2.every((o) => o.state === 'PENDING')).toBe(true);

    expect(await logs()).toEqual([
      expect.objectContaining({ action: 'custom_reminder.created' }),
      { action: 'custom_reminder.disabled', fields: '["enabled"]', entity_type: 'custom_reminder' },
      { action: 'custom_reminder.enabled', fields: '["enabled"]', entity_type: 'custom_reminder' },
    ]);
  });

  it('returns the reminder unchanged for the same state', async () => {
    const { customReminders: reminders, create, db } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    const before = await snapshot(db);
    expect(await reminders.setEnabled({ id: r.id, version: 1, enabled: true })).toEqual(r);
    expect(await snapshot(db)).toEqual(before);

    const off = await reminders.setEnabled({ id: r.id, version: 1, enabled: false });
    const mid = await snapshot(db);
    expect(await reminders.setEnabled({ id: r.id, version: 2, enabled: false })).toEqual(off);
    expect(await snapshot(db)).toEqual(mid);
    // The same state with a stale version is still a conflict.
    const stale = await rejection(reminders.setEnabled({ id: r.id, version: 1, enabled: false }));
    expect(stale.code).toBe(ErrorCode.CONFLICT);
  });

  it('keeps an enabled past one-off as Past', async () => {
    const { create, at } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    const later = at('2026-12-10T00:00:00.000Z');
    await later.setEnabled({ id: r.id, version: 1, enabled: false });
    const on = await later.setEnabled({ id: r.id, version: 2, enabled: true });
    expect(on).toMatchObject({ enabled: true, status: 'PAST', nextTriggerAt: null, version: 3 });
    expect(await later.get(r.id)).toMatchObject({ status: 'PAST' });
  });
});

describe('custom reminders: enable after a pet restore', () => {
  it('bumps the schedule version even with no future rows', async () => {
    const { create, pass, at, occurrences, schedule, setArchived, logs } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    await pass(NOW.toISOString()).reconcile();
    await setArchived(NOW.toISOString());
    await pass(NOW.toISOString()).reconcile();
    // 20 days later every suppressed row is past.
    const later = '2026-12-28T00:00:00.000Z';
    await setArchived(null);
    await pass(later).reconcile();
    expect(await schedule()).toMatchObject({ suppressed_by_archive: 1, schedule_version: 1 });
    const suppressed = await occurrences();
    expect(suppressed.every((o) => o.state === 'SUPPRESSED')).toBe(true);

    const read = await at(later).get(r.id);
    expect(read).toMatchObject({ status: 'DISABLED', offReason: 'PET_ARCHIVED', version: 1 });

    const on = await at(later).setEnabled({ id: r.id, version: read.version, enabled: true });
    expect(on).toMatchObject({ status: 'ACTIVE', enabled: true, version: 2 });
    expect(await schedule()).toMatchObject({
      suppressed_by_archive: 0,
      schedule_version: 2,
      version: 3, // the pass bumped it once when suppressing
    });
    expect((await logs()).at(-1)).toMatchObject({
      action: 'custom_reminder.enabled',
      fields: '["enabled"]',
    });

    await pass(later).reconcile();
    const rows = await occurrences();
    expect(rows.filter((o) => o.schedule_version === 1)).toEqual(suppressed);
    const v2 = rows.filter((o) => o.schedule_version === 2);
    expect(v2).toHaveLength(14);
    expect(v2[0]).toMatchObject({
      occurrence_key: `custom:${r.id}:2026-12-28`,
      state: 'PENDING',
    });
  });

  it('leaves a restored-but-suppressed reminder unchanged when asked to turn it off', async () => {
    const { create, pass, at, setArchived, db, schedule } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    await pass(NOW.toISOString()).reconcile();
    await setArchived(NOW.toISOString());
    await pass(NOW.toISOString()).reconcile();
    await setArchived(null);
    const later = '2026-12-28T00:00:00.000Z'; // every suppressed row is past
    await pass(later).reconcile();

    const read = await at(later).get(r.id);
    expect(read).toMatchObject({ enabled: true, status: 'DISABLED', offReason: 'PET_ARCHIVED' });
    const before = await snapshot(db);
    const same = await at(later).setEnabled({ id: r.id, version: read.version, enabled: false });
    expect(same).toEqual(read);
    expect(await snapshot(db)).toEqual(before);
    expect(await schedule()).toMatchObject({ suppressed_by_archive: 1 });
    expect(await at(later).get(r.id)).toMatchObject({
      status: 'DISABLED',
      offReason: 'PET_ARCHIVED',
      version: read.version,
    });
  });

  it('cancels future suppressed alerts so they come back', async () => {
    const { create, pass, at, occurrences, setArchived } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    await pass(NOW.toISOString()).reconcile();
    await setArchived(NOW.toISOString());
    await pass(NOW.toISOString()).reconcile();
    await setArchived(null);
    const later = '2026-12-10T00:00:00.000Z'; // 08:00 on 10 Dec
    await pass(later).reconcile();

    const before = await occurrences();
    expect(before.every((o) => o.state === 'SUPPRESSED')).toBe(true);
    await at(later).setEnabled({ id: r.id, version: 1, enabled: true });

    const after = await occurrences();
    // 8 and 9 Dec (and 10 Dec's 09:00 is still ahead) : only rows with a future trigger move.
    for (const o of after) {
      expect(o.state).toBe(o.trigger_at_utc > later ? 'CANCELED' : 'SUPPRESSED');
    }
    await pass(later).reconcile();
    const v2 = (await occurrences()).filter((o) => o.schedule_version === 2);
    expect(v2.map((o) => o.occurrence_key)).toEqual(
      Array.from(
        { length: 14 },
        (_, i) => `custom:${r.id}:2026-12-${String(10 + i).padStart(2, '0')}`,
      ),
    );
    expect(v2.every((o) => o.state === 'PENDING')).toBe(true);
  });
});

describe('custom reminders: setEnabled refusals', () => {
  it('refuses a stale version', async () => {
    const { customReminders: reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    const v2 = await reminders.setEnabled({ id: r.id, version: 1, enabled: false });
    const error = await rejection(reminders.setEnabled({ id: r.id, version: 1, enabled: true }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(STALE);
    expect(error.details).toEqual({ current: v2 });
  });

  it('is not found for an unknown reminder or an archived pet', async () => {
    const { customReminders: reminders, create, setArchived, db } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope']) {
      const error = await rejection(reminders.setEnabled({ id, version: 1, enabled: false }));
      expect(error.code).toBe(ErrorCode.NOT_FOUND);
    }
    await setArchived(NOW.toISOString());
    const before = await snapshot(db);
    const error = await rejection(reminders.setEnabled({ id: r.id, version: 1, enabled: false }));
    expect(error.code).toBe(ErrorCode.NOT_FOUND);
    expect(error.details).toBeNull();
    expect(await snapshot(db)).toEqual(before);
  });

  it('rejects bad shapes', async () => {
    const { customReminders: reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    const fields = async (input: unknown) =>
      fieldsOf(await rejection(reminders.setEnabled(input as never)));
    expect(await fields({ id: r.id, version: 1 })).toEqual({ enabled: [REQUIRED] });
    expect(await fields({ id: r.id, version: 1, enabled: 'yes' })).toEqual({ enabled: [INVALID] });
    expect(await fields({ id: r.id, version: 0, enabled: true, extra: 1 })).toEqual({
      version: [VERSION],
      extra: ["This field isn't allowed."],
    });
    expect(await fields({ version: 1, enabled: true })).toEqual({ id: [INVALID] });
  });
});

import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, VERSION } from '../shape';
import { createRemindersRepository } from '../reminders/reminders-repository';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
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

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const clock = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  /** The custom reminders repository with the clock moved to `iso`. */
  const at = (iso: string) => createCustomReminderRepository(data.db, clock(iso), data.ownerId);
  /** The reminder pass with the clock moved to `iso`. */
  const pass = (iso: string) => createRemindersRepository(data.db, clock(iso), data.ownerId);
  /** Creates a reminder for Mochi, with the clock at `iso` (default: now). */
  const create = (
    input: Omit<CreateCustomReminderInput, 'petId' | 'title'>,
    iso = NOW.toISOString(),
  ) =>
    createCustomReminderRepository(data.db, clock(iso), data.ownerId).create({
      petId: pet.id,
      title: 'Buy food',
      ...input,
    });
  const occurrences = () =>
    data.db.read((c) =>
      c.all<OccurrenceRow>(
        `SELECT schedule_version, occurrence_key, trigger_at_utc, state FROM reminder_occurrences
         ORDER BY schedule_version, occurrence_key`,
      ),
    );
  const lastLog = () =>
    data.db.read((c) =>
      c.get<{ action: string; entity_type: string; fields: string; entity_version: number }>(
        `SELECT action, entity_type, fields, entity_version FROM change_log
         ORDER BY rowid DESC LIMIT 1`,
      ),
    );
  return { ...data, pet, at, pass, create, occurrences, lastLog, reminders: data.customReminders };
}

const snapshot = (db: Database) =>
  db.read(async (c) => ({
    reminders: await c.all('SELECT * FROM custom_reminders ORDER BY id'),
    schedules: await c.all('SELECT * FROM reminder_schedules ORDER BY id'),
    logs: (await c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'))!.n,
  }));

describe('custom reminders: update a one-off', () => {
  it('moves a one-off to a new future time', async () => {
    const { reminders, create, pass, occurrences, lastLog } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    await pass(NOW.toISOString()).reconcile();

    const updated = await reminders.update({
      id: r.id,
      version: 1,
      startDate: '2026-12-10',
      startTime: '08:30',
    });
    expect(updated).toMatchObject({
      startDate: '2026-12-10',
      startTime: '08:30',
      version: 2,
      status: 'ACTIVE',
      nextTriggerAt: '2026-12-10T00:30:00.000Z',
    });
    expect(await lastLog()).toEqual({
      action: 'custom_reminder.updated',
      entity_type: 'custom_reminder',
      fields: '["startsAtLocal"]',
      entity_version: 2,
    });

    await pass(NOW.toISOString()).reconcile();
    expect((await occurrences()).map((o) => [o.occurrence_key, o.state])).toEqual([
      [`custom:${r.id}:2026-12-09T07:00`, 'CANCELED'],
      [`custom:${r.id}:2026-12-10T08:30`, 'PENDING'],
    ]);
  });

  it('moves a one-off after it fired', async () => {
    const { at, create, pass, occurrences } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    await pass(NOW.toISOString()).reconcile();
    const fired = '2026-12-09T00:00:00.000Z'; // 08:00 on 9 Dec, after the 07:00 alert
    await pass(fired).reconcile();
    expect((await occurrences())[0]).toMatchObject({ state: 'AVAILABLE' });

    const updated = await at(fired).update({
      id: r.id,
      version: 1,
      startDate: '2026-12-11',
      startTime: '09:00',
    });
    expect(updated).toMatchObject({ status: 'ACTIVE', version: 2 });

    await pass(fired).reconcile();
    expect((await occurrences()).map((o) => [o.occurrence_key, o.state])).toEqual([
      [`custom:${r.id}:2026-12-09T07:00`, 'AVAILABLE'],
      [`custom:${r.id}:2026-12-11T09:00`, 'PENDING'],
    ]);
  });

  it('refuses a past new time', async () => {
    const { reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    const error = await rejection(
      reminders.update({ id: r.id, version: 1, startDate: '2026-12-08', startTime: '07:00' }),
    );
    expect(fieldsOf(error)).toEqual({ startTime: ['Choose a time in the future.'] });
  });

  it('refuses an end date on a one-off', async () => {
    const { reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    const error = await rejection(reminders.update({ id: r.id, version: 1, endsOn: '2026-12-20' }));
    expect(fieldsOf(error)).toEqual({ endsOn: ['Only a daily reminder can have an end date.'] });
  });
});

describe('custom reminders: update a daily', () => {
  it("changes a daily's time from the next alert", async () => {
    const { at, create, pass, occurrences } = await setup();
    const early = '2026-12-07T23:00:00.000Z'; // 07:00 on 8 Dec, an hour before the alert
    const r = await create(
      { startDate: '2026-12-08', startTime: '08:00', recurrence: 'DAILY' },
      early,
    );
    await pass(early).reconcile();

    const updated = await at(early).update({ id: r.id, version: 1, startTime: '09:00' });
    expect(updated).toMatchObject({ startTime: '09:00', version: 2 });
    await pass(early).reconcile();

    const rows = await occurrences();
    const today = rows.filter((o) => o.occurrence_key === `custom:${r.id}:2026-12-08`);
    expect(today.map((o) => [o.schedule_version, o.trigger_at_utc, o.state])).toEqual([
      [1, '2026-12-08T00:00:00.000Z', 'CANCELED'],
      [2, '2026-12-08T01:00:00.000Z', 'PENDING'],
    ]);
  });

  it('skips today after it fired', async () => {
    const { at, create, pass, occurrences } = await setup();
    const early = '2026-12-07T23:00:00.000Z';
    const r = await create(
      { startDate: '2026-12-08', startTime: '08:00', recurrence: 'DAILY' },
      early,
    );
    await pass(early).reconcile();
    const nine = '2026-12-08T01:00:00.000Z'; // 09:00, after the 08:00 alert
    await pass(nine).reconcile();

    const updated = await at(nine).update({ id: r.id, version: 1, startTime: '10:00' });
    expect(updated).toMatchObject({ status: 'ACTIVE', nextTriggerAt: '2026-12-09T02:00:00.000Z' });

    await pass(nine).reconcile();
    const rows = await occurrences();
    expect(rows.filter((o) => o.occurrence_key === `custom:${r.id}:2026-12-08`)).toEqual([
      expect.objectContaining({ state: 'AVAILABLE', trigger_at_utc: NOW.toISOString() }),
    ]);
    expect(rows.some((o) => o.trigger_at_utc === '2026-12-08T02:00:00.000Z')).toBe(false);
  });

  it("gives no alert today when a daily's time moves to one already passed", async () => {
    const { at, create, pass, occurrences } = await setup();
    const r = await create(
      { startDate: '2026-12-07', startTime: '10:00', recurrence: 'DAILY' },
      '2026-12-06T00:00:00.000Z',
    );
    await pass(NOW.toISOString()).reconcile();

    const nine = '2026-12-08T01:00:00.000Z';
    const updated = await at(nine).update({ id: r.id, version: 1, startTime: '08:30' });
    expect(updated.nextTriggerAt).toBe('2026-12-09T00:30:00.000Z');
    await pass(nine).reconcile();

    const today = (await occurrences()).filter(
      (o) => o.occurrence_key === `custom:${r.id}:2026-12-08`,
    );
    expect(today.map((o) => o.state)).toEqual(['CANCELED']);
  });

  it('refuses a new start date once a daily has begun', async () => {
    const { at, create } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    const later = at('2026-12-09T00:00:00.000Z');
    const error = await rejection(later.update({ id: r.id, version: 1, startDate: '2026-12-12' }));
    expect(fieldsOf(error)).toEqual({
      startDate: ["The start date can't change after a daily reminder has begun."],
    });
  });

  it('still moves the start date weeks ahead when its time falls in a gap after a zone change', async () => {
    const { reminders, create, owner } = await setup();
    const r = await create({ startDate: '2027-03-14', startTime: '02:30', recurrence: 'DAILY' });
    await owner.update({
      version: (await owner.get()).version,
      timeZone: 'America/New_York',
    });
    const updated = await reminders.update({ id: r.id, version: 1, startDate: '2027-03-20' });
    expect(updated).toMatchObject({ startDate: '2027-03-20', version: 2 });
  });

  it('ignores a repeated choice on a begun daily when the time does not change', async () => {
    const { at, owner, pet, db, lastLog } = await setup();
    await owner.update({ version: (await owner.get()).version, timeZone: 'Europe/London' });
    const r = await at(NOW.toISOString()).create({
      petId: pet.id,
      title: 'Brush',
      startDate: '2027-10-31', // 01:30 happens twice in London
      startTime: '01:30',
      recurrence: 'DAILY',
      repeated: 'LATER',
    });
    expect(r.repeatedTime).toBe('LATER');
    const later = at('2027-11-02T00:00:00.000Z');
    const before = await snapshot(db);
    const same = await later.update({ id: r.id, version: 1, repeated: 'EARLIER' });
    expect(same).toEqual(await later.get(r.id));
    expect(same).toMatchObject({ repeatedTime: 'LATER', version: 1 });
    expect(await snapshot(db)).toEqual(before);
    expect((await lastLog())!.action).toBe('custom_reminder.created');
  });

  it("counts a daily's passed pending alert as today's before the pass runs", async () => {
    const { at, create, pass } = await setup();
    const early = '2026-12-07T23:00:00.000Z'; // 07:00 on 8 Dec
    const r = await create(
      { startDate: '2026-12-08', startTime: '08:00', recurrence: 'DAILY' },
      early,
    );
    await pass(early).reconcile();
    const nine = '2026-12-08T01:00:00.000Z'; // 09:00: the 08:00 alert has passed, no pass yet
    const updated = await at(nine).update({ id: r.id, version: 1, startTime: '10:00' });
    expect(updated.nextTriggerAt).toBe('2026-12-09T02:00:00.000Z');
  });

  it('moves the start date while the start is still ahead', async () => {
    const { reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'DAILY' });
    const updated = await reminders.update({
      id: r.id,
      version: 1,
      startDate: '2026-12-12',
      endsOn: '2026-12-20',
    });
    expect(updated).toMatchObject({ startDate: '2026-12-12', endsOn: '2026-12-20' });
    const past = await rejection(
      reminders.update({ id: r.id, version: 2, startDate: '2026-12-08', startTime: '07:00' }),
    );
    expect(fieldsOf(past)).toEqual({ startTime: ['Choose a time in the future.'] });
  });

  it('allows a title edit on an old reminder', async () => {
    const { at, create, lastLog } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    const later = at('2026-12-20T00:00:00.000Z');
    const updated = await later.update({
      id: r.id,
      version: 1,
      title: ' Eye drops ',
      startDate: '2026-12-08',
      startTime: '09:00',
    });
    expect(updated).toMatchObject({ title: 'Eye drops', version: 2, startTime: '09:00' });
    expect(await lastLog()).toMatchObject({ fields: '["title"]' });
    expect((await lastLog())!.fields).not.toContain('Eye');
  });

  it('checks the end date against the start, and null clears it', async () => {
    const { reminders, create } = await setup();
    const r = await create({
      startDate: '2026-12-10',
      startTime: '09:00',
      recurrence: 'DAILY',
      endsOn: '2026-12-15',
    });
    const before = await rejection(
      reminders.update({ id: r.id, version: 1, endsOn: '2026-12-09' }),
    );
    expect(fieldsOf(before)).toEqual({ endsOn: ["The end date can't be before the start date."] });
    // Moving the start past the kept end date is caught too.
    const moved = await rejection(
      reminders.update({ id: r.id, version: 1, startDate: '2026-12-16' }),
    );
    expect(fieldsOf(moved)).toEqual({ endsOn: ["The end date can't be before the start date."] });

    const cleared = await reminders.update({ id: r.id, version: 1, endsOn: null });
    expect(cleared).toMatchObject({ endsOn: null, version: 2 });
  });

  it('shows Ended for an end date that is already past', async () => {
    const { at, create } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    const later = at('2026-12-12T00:00:00.000Z');
    const updated = await later.update({ id: r.id, version: 1, endsOn: '2026-12-10' });
    expect(updated).toMatchObject({ status: 'ENDED', nextTriggerAt: null, endsOn: '2026-12-10' });
  });
});

describe('custom reminders: update refusals', () => {
  it('returns the reminder unchanged when nothing changed', async () => {
    const { reminders, create, db } = await setup();
    const r = await create({
      startDate: '2026-12-10',
      startTime: '09:00',
      recurrence: 'DAILY',
      endsOn: '2026-12-15',
    });
    const before = await snapshot(db);
    const same = await reminders.update({
      id: r.id,
      version: 1,
      title: ' Buy food ',
      startDate: '2026-12-10',
      startTime: '09:00',
      endsOn: '2026-12-15',
    });
    expect(same).toEqual(r);
    expect(await reminders.update({ id: r.id, version: 1 })).toEqual(r);
    expect(await snapshot(db)).toEqual(before);

    await reminders.update({ id: r.id, version: 1, title: 'Other' });
    const stale = await rejection(reminders.update({ id: r.id, version: 1, title: 'Other' }));
    expect(stale.code).toBe(ErrorCode.CONFLICT);
  });

  it('refuses a stale version', async () => {
    const { reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    const v2 = await reminders.update({ id: r.id, version: 1, title: 'Second' });
    const error = await rejection(reminders.update({ id: r.id, version: 1, title: 'Third' }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(STALE);
    expect(error.details).toEqual({ current: v2 });
    expect(v2.version).toBe(2);
    // A stale version wins over a field error.
    const both = await rejection(reminders.update({ id: r.id, version: 1, title: '' }));
    expect(both.code).toBe(ErrorCode.CONFLICT);
  });

  it("is not found for unknown, malformed, another owner's or an archived pet's reminder", async () => {
    const { reminders, create, db, pet } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    const other = await addOtherOwnerPet(db);
    const otherId = '01900000-0000-7000-8000-0000000000c1';
    await db.write(['custom_reminders'], (c) =>
      c.run(
        `INSERT INTO custom_reminders (id, owner_id, pet_id, title, starts_at_local, time_zone,
           created_at, updated_at)
         VALUES (?, ?, ?, 'Theirs', '2026-12-10T09:00:00', 'UTC', ?, ?)`,
        [otherId, other.ownerId, other.petId, NOW.toISOString(), NOW.toISOString()],
      ),
    );
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', otherId]) {
      const error = await rejection(reminders.update({ id, version: 1, title: 'X' }));
      expect(error.code).toBe(ErrorCode.NOT_FOUND);
      expect(error.details).toBeNull();
    }
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), pet.id]),
    );
    const archived = await rejection(reminders.update({ id: r.id, version: 1, title: 'X' }));
    expect(archived.code).toBe(ErrorCode.NOT_FOUND);
    // Not found wins over a stale version.
    const stale = await rejection(reminders.update({ id: r.id, version: 9, title: 'X' }));
    expect(stale.code).toBe(ErrorCode.NOT_FOUND);
  });

  it('rejects bad shapes', async () => {
    const { reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    const fields = async (input: unknown) =>
      fieldsOf(await rejection(reminders.update(input as never)));
    expect(await fields({ id: r.id, version: 1, recurrence: 'DAILY', petId: r.petId })).toEqual({
      recurrence: [NOT_ALLOWED],
      petId: [NOT_ALLOWED],
    });
    expect(await fields({ id: r.id, version: 0 })).toEqual({ version: [VERSION] });
    expect(await fields({ id: r.id, version: '1' })).toEqual({ version: [VERSION] });
    expect(await fields({ version: 1 })).toEqual({ id: [INVALID] });
    expect(await fields({ id: r.id, version: 1, title: 5, repeated: 'BOTH', endsOn: 7 })).toEqual({
      title: [INVALID],
      repeated: [INVALID],
      endsOn: [INVALID],
    });
  });

  it('lists every field error together', async () => {
    const { reminders, create } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'DAILY' });
    const error = await rejection(
      reminders.update({
        id: r.id,
        version: 1,
        title: '',
        startDate: '2026-12-08',
        startTime: '07:00',
        endsOn: '2026-12-01',
      }),
    );
    expect(Object.keys(fieldsOf(error)).sort()).toEqual(['endsOn', 'startTime', 'title']);
  });

  it('writes nothing when refused', async () => {
    const { reminders, create, db } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    await reminders.update({ id: r.id, version: 1, title: 'Second' });
    const before = await snapshot(db);
    await rejection(reminders.update({ id: r.id, version: 2, title: '', endsOn: '2026-12-20' }));
    await rejection(reminders.update({ id: r.id, version: 1, title: 'Third' }));
    await rejection(reminders.update({ id: 'nope', version: 1, title: 'Third' }));
    expect(await snapshot(db)).toEqual(before);
  });

  it('reads the clock once for a write', async () => {
    const { create, db, deps, ownerId } = await setup();
    const r = await create({ startDate: '2026-12-10', startTime: '09:00', recurrence: 'NONE' });
    let calls = 0;
    const repo = createCustomReminderRepository(
      db,
      { ...deps, now: () => new Date(NOW.getTime() + calls++) },
      ownerId,
    );
    const updated = await repo.update({ id: r.id, version: 1, title: 'Second' });
    // `recordChange` reads the clock for the log; the write and the read use the first reading.
    expect(calls).toBeLessThanOrEqual(2);
    expect(updated.updatedAt).toBe(NOW.toISOString());
  });
});

import { describe, expect, it } from 'vitest';
import { createCustomReminderRepository } from '../custom-reminders/custom-reminder-repository';
import { openReadyTestData } from '../testing/test-data';
import type { CreateCustomReminderInput } from '../types';
import { customSource } from './custom-source';
import { createRemindersRepository } from './reminders-repository';

// The owner is in Asia/Manila (UTC+8): 2026-12-08T00:00Z is 08:00 local on 8 Dec.
const START = new Date('2026-12-08T00:00:00Z');

interface OccurrenceRow {
  id: string;
  schedule_id: string;
  schedule_version: number;
  occurrence_key: string;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
}

interface ScheduleRow {
  id: string;
  custom_reminder_id: string | null;
  care_record_id: string | null;
  care_record_kind: string | null;
  schedule_version: number;
  suppressed_by_archive: number;
}

async function setup(now = START) {
  const data = await openReadyTestData({ now });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  /** The reminders repository with the clock moved to `iso`. */
  const at = (iso: string) =>
    createRemindersRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);
  /** Creates a custom reminder for Mochi with the clock at `iso`. */
  const create = (
    input: Omit<CreateCustomReminderInput, 'petId' | 'title'>,
    iso = now.toISOString(),
  ) =>
    createCustomReminderRepository(
      data.db,
      { ...data.deps, now: () => new Date(iso) },
      data.ownerId,
    ).create({ petId: pet.id, title: 'Buy food', ...input });
  const occurrences = () =>
    data.db.read((c) =>
      c.all<OccurrenceRow>(
        'SELECT * FROM reminder_occurrences ORDER BY schedule_version, occurrence_key',
      ),
    );
  const schedules = () =>
    data.db.read((c) => c.all<ScheduleRow>('SELECT * FROM reminder_schedules ORDER BY id'));
  const sql = (query: string, params: (string | number | null)[] = []) =>
    data.db.write(['pets', 'custom_reminders', 'notification_handoffs'], (c) =>
      c.run(query, params),
    );
  const desired = async (iso: string) => {
    const prefs = await data.reminderPreferences.get();
    return data.db.read((c) =>
      customSource.desired(c, {
        ownerId: data.ownerId,
        zone: 'Asia/Manila',
        prefs,
        now: new Date(iso),
      }),
    );
  };
  return { ...data, pet, at, create, occurrences, schedules, sql, desired };
}

/** 2026-12-DD at 09:00 Manila, as stored. */
const nineAm = (day: number) => `2026-12-${String(day).padStart(2, '0')}T01:00:00.000Z`;
const days = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `2026-12-${String(from + i).padStart(2, '0')}`);

describe('customSource: a one-off', () => {
  it('gets one pending alert, on the schedule created with the reminder', async () => {
    const { create, reminders, occurrences, schedules } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    const [created] = await schedules();

    await reminders.reconcile();

    expect(await schedules()).toEqual([
      expect.objectContaining({
        id: created!.id,
        custom_reminder_id: r.id,
        care_record_id: null,
        care_record_kind: null,
        schedule_version: 1,
        suppressed_by_archive: 0,
      }),
    ]);
    expect(await occurrences()).toEqual([
      expect.objectContaining({
        schedule_id: created!.id,
        schedule_version: 1,
        occurrence_key: `custom:${r.id}:2026-12-09T07:00`,
        trigger_at_utc: '2026-12-08T23:00:00.000Z',
        state: 'PENDING',
      }),
    ]);
    // A second pass changes nothing.
    expect(await reminders.reconcile()).toEqual({
      added: 0,
      canceled: 0,
      suppressed: 0,
      available: 0,
    });
  });

  it('has no alert yet when it starts more than 13 days out', async () => {
    const { create, reminders, occurrences } = await setup();
    await create({ startDate: '2026-12-23', startTime: '07:00', recurrence: 'NONE' });
    await reminders.reconcile();
    expect(await occurrences()).toEqual([]);
  });
});

describe('customSource: a daily reminder', () => {
  it('gets 14 days ahead, each expiring at the next one', async () => {
    const { create, reminders, occurrences, at } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });

    await reminders.reconcile();

    const rows = await occurrences();
    expect(rows.map((o) => [o.occurrence_key, o.trigger_at_utc, o.state])).toEqual(
      days(8, 21).map((d, i) => [`custom:${r.id}:${d}`, nineAm(8 + i), 'PENDING']),
    );

    // 9 Dec at 09:00, exactly 24 hours after the 8 Dec alert: the 24-hour rule would still show
    // it, but the 9 Dec alert is due, so it expires. The 9 Dec alert reaches the inbox and the
    // 22 Dec one is added.
    expect(await at(nineAm(9)).reconcile()).toEqual({
      added: 1,
      canceled: 0,
      suppressed: 1,
      available: 1,
    });
    const after = await occurrences();
    expect(after.slice(0, 2).map((o) => [o.occurrence_key, o.state])).toEqual([
      [`custom:${r.id}:2026-12-08`, 'SUPPRESSED'],
      [`custom:${r.id}:2026-12-09`, 'AVAILABLE'],
    ]);
    expect(after.at(-1)!.occurrence_key).toBe(`custom:${r.id}:2026-12-22`);
  });

  it('starts at the start date, and has no expiry on its end date', async () => {
    const { create, desired, reminders, at, occurrences } = await setup();
    const r = await create({
      startDate: '2026-12-09',
      startTime: '09:00',
      recurrence: 'DAILY',
      endsOn: '2026-12-11',
    });

    expect(await desired(START.toISOString())).toEqual([
      {
        source: { kind: 'CUSTOM', id: r.id },
        occurrenceKey: `custom:${r.id}:2026-12-09`,
        plannedTrigger: nineAm(9),
        lateTrigger: null,
        expiresAt: nineAm(10),
      },
      {
        source: { kind: 'CUSTOM', id: r.id },
        occurrenceKey: `custom:${r.id}:2026-12-10`,
        plannedTrigger: nineAm(10),
        lateTrigger: null,
        expiresAt: nineAm(11),
      },
      {
        source: { kind: 'CUSTOM', id: r.id },
        occurrenceKey: `custom:${r.id}:2026-12-11`,
        plannedTrigger: nineAm(11),
        lateTrigger: null,
        expiresAt: null,
      },
    ]);

    await reminders.reconcile();
    // Exactly when a 12 Dec alert would have been due, and 24 hours after the 11 Dec one: with
    // no expiry the 24-hour rule still lets the last alert through.
    await at(nineAm(12)).reconcile();
    expect((await occurrences()).map((o) => o.state)).toEqual([
      'SUPPRESSED',
      'SUPPRESSED',
      'AVAILABLE',
    ]);
  });

  it("reaches the inbox the next morning after yesterday's alert was shown", async () => {
    const { create, at, occurrences } = await setup(new Date('2026-12-05T00:00:00Z'));
    const r = await create({ startDate: '2026-12-06', startTime: '08:00', recurrence: 'DAILY' });

    // First pass on 8 Dec at 07:00 local: 6 and 7 Dec are past and never back-filled.
    await at('2026-12-07T23:00:00.000Z').reconcile();
    const first = await occurrences();
    expect(first[0]!.occurrence_key).toBe(`custom:${r.id}:2026-12-08`);
    expect(first).toHaveLength(14);

    await at('2026-12-07T23:00:00.000Z').recordHandoffs([first[0]!.id]);
    // 9 Dec at 07:30 local: the OS showed the 8 Dec alert while the app was closed.
    await at('2026-12-08T23:30:00.000Z').reconcile();

    const rows = await occurrences();
    expect(rows[0]).toMatchObject({
      occurrence_key: `custom:${r.id}:2026-12-08`,
      state: 'AVAILABLE',
      available_at: '2026-12-08T00:00:00.000Z',
    });
    expect(rows.slice(1).every((o) => o.state === 'PENDING')).toBe(true);
    expect(rows.map((o) => o.occurrence_key)).not.toContain(`custom:${r.id}:2026-12-06`);
    expect(rows.map((o) => o.occurrence_key)).not.toContain(`custom:${r.id}:2026-12-07`);
  });
});

describe('customSource: a passed pending alert is delivered, not canceled', () => {
  it('after a one-off is moved', async () => {
    const { create, reminders, sql, at, occurrences } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    await reminders.reconcile();

    // The 07:00 alert fires at 23:00Z; before the next pass the owner moves it to tomorrow.
    await sql(`UPDATE custom_reminders SET starts_at_local = '2026-12-10T07:00:00' WHERE id = ?`, [
      r.id,
    ]);
    await at('2026-12-08T23:05:00.000Z').reconcile();

    expect(await occurrences()).toEqual([
      expect.objectContaining({
        occurrence_key: `custom:${r.id}:2026-12-09T07:00`,
        state: 'AVAILABLE',
        available_at: '2026-12-08T23:05:00.000Z',
      }),
      expect.objectContaining({
        occurrence_key: `custom:${r.id}:2026-12-10T07:00`,
        trigger_at_utc: '2026-12-09T23:00:00.000Z',
        state: 'PENDING',
      }),
    ]);
  });

  it('after a one-off still ahead is moved, its old alert is canceled', async () => {
    const { create, reminders, sql, occurrences } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    await reminders.reconcile();
    await sql(`UPDATE custom_reminders SET starts_at_local = '2026-12-10T07:00:00' WHERE id = ?`, [
      r.id,
    ]);
    await reminders.reconcile();
    expect((await occurrences()).map((o) => [o.occurrence_key, o.state])).toEqual([
      [`custom:${r.id}:2026-12-09T07:00`, 'CANCELED'],
      [`custom:${r.id}:2026-12-10T07:00`, 'PENDING'],
    ]);
  });

  it('after a daily reminder is disabled', async () => {
    const { create, reminders, sql, at, occurrences } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    await reminders.reconcile();

    // 8 Dec's 09:00 alert has fired; the owner disables the reminder before the next pass.
    await sql('UPDATE custom_reminders SET enabled = 0 WHERE id = ?', [r.id]);
    await at('2026-12-08T01:10:00.000Z').reconcile();

    const rows = await occurrences();
    expect(rows[0]).toMatchObject({
      occurrence_key: `custom:${r.id}:2026-12-08`,
      state: 'AVAILABLE',
      available_at: '2026-12-08T01:10:00.000Z',
    });
    expect(rows.slice(1).map((o) => o.state)).toEqual(Array(13).fill('CANCELED'));
  });
});

describe('customSource: an archived pet', () => {
  it('suppresses the schedule, even with no pending rows, and a restore keeps it off', async () => {
    const { create, reminders, sql, at, occurrences, schedules, pet } = await setup();
    await create({ startDate: '2026-12-28', startTime: '09:00', recurrence: 'DAILY' });
    await reminders.reconcile();
    expect(await occurrences()).toEqual([]);

    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [START.toISOString(), pet.id]);
    await reminders.reconcile();
    const [schedule] = await schedules();
    expect(schedule).toMatchObject({ suppressed_by_archive: 1, schedule_version: 1 });

    await sql('UPDATE pets SET archived_at = NULL WHERE id = ?', [pet.id]);
    await reminders.reconcile();
    // Even once the start is inside the 14-day window.
    await at('2026-12-20T00:00:00.000Z').reconcile();
    expect(await occurrences()).toEqual([]);
    expect((await schedules())[0]).toMatchObject({ suppressed_by_archive: 1 });
  });

  it('suppresses its pending alerts', async () => {
    const { create, reminders, sql, occurrences, pet } = await setup();
    await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    await reminders.reconcile();
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [START.toISOString(), pet.id]);

    const result = await reminders.reconcile();
    expect(result).toMatchObject({ suppressed: 14, canceled: 0 });
    expect(new Set((await occurrences()).map((o) => o.state))).toEqual(new Set(['SUPPRESSED']));
  });
});

describe('customSource: disable and enable', () => {
  it('disable cancels pending alerts; re-enabling makes a new version', async () => {
    const { create, sql, at, occurrences, schedules } = await setup();
    const r = await create({ startDate: '2026-12-08', startTime: '09:00', recurrence: 'DAILY' });
    const later = at('2026-12-08T01:00:00.000Z');
    await at(START.toISOString()).reconcile();
    await later.reconcile(); // 8 Dec's alert reaches the inbox.

    await sql('UPDATE custom_reminders SET enabled = 0 WHERE id = ?', [r.id]);
    expect(await later.reconcile()).toMatchObject({ canceled: 13, added: 0 });

    await sql('UPDATE custom_reminders SET enabled = 1 WHERE id = ?', [r.id]);
    expect(await later.reconcile()).toMatchObject({ added: 13, canceled: 0 });

    expect((await schedules())[0]).toMatchObject({ schedule_version: 2 });
    const rows = await occurrences();
    const v2 = rows.filter((o) => o.schedule_version === 2);
    expect(v2.map((o) => [o.occurrence_key, o.state])).toEqual(
      days(9, 21).map((d) => [`custom:${r.id}:${d}`, 'PENDING']),
    );
    const available = rows.filter((o) => o.state === 'AVAILABLE');
    expect(available.map((o) => [o.schedule_version, o.occurrence_key])).toEqual([
      [1, `custom:${r.id}:2026-12-08`],
    ]);
  });
});

describe('checkSource for a custom alert', () => {
  async function ready() {
    const s = await setup();
    const r = await s.create({
      startDate: '2026-12-08',
      startTime: '09:00',
      recurrence: 'DAILY',
    });
    await s.reminders.reconcile();
    const rows = await s.occurrences();
    const byDate = (d: string) => rows.find((o) => o.occurrence_key === `custom:${r.id}:${d}`)!;
    return { ...s, r, byDate };
  }

  it('is available while the reminder is on', async () => {
    const { reminders, r, byDate, pet } = await ready();
    expect(await reminders.checkSource(byDate('2026-12-10').id)).toEqual({
      available: true,
      kind: 'CUSTOM',
      petId: pet.id,
      customReminderId: r.id,
    });
  });

  it('is available for a one-off', async () => {
    const { create, reminders, occurrences, pet } = await setup();
    const r = await create({ startDate: '2026-12-09', startTime: '07:00', recurrence: 'NONE' });
    await reminders.reconcile();
    const [row] = await occurrences();
    expect(await reminders.checkSource(row!.id)).toEqual({
      available: true,
      kind: 'CUSTOM',
      petId: pet.id,
      customReminderId: r.id,
    });
  });

  it('is unavailable once disabled', async () => {
    const { reminders, r, byDate, sql } = await ready();
    await sql('UPDATE custom_reminders SET enabled = 0 WHERE id = ?', [r.id]);
    expect(await reminders.checkSource(byDate('2026-12-10').id)).toEqual({ available: false });
  });

  it('is unavailable once the pet is archived', async () => {
    const { reminders, byDate, sql, pet } = await ready();
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [START.toISOString(), pet.id]);
    expect(await reminders.checkSource(byDate('2026-12-10').id)).toEqual({ available: false });
  });

  it('is unavailable after a restore, while the archive still suppresses the schedule', async () => {
    const { at, byDate, sql, pet } = await ready();
    const later = at('2026-12-08T01:00:00.000Z');
    await later.reconcile(); // 8 Dec's alert reaches the inbox.
    const shown = byDate('2026-12-08').id;
    expect(await later.checkSource(shown)).toMatchObject({ available: true });

    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [START.toISOString(), pet.id]);
    await later.reconcile();
    await sql('UPDATE pets SET archived_at = NULL WHERE id = ?', [pet.id]);
    expect(await later.checkSource(shown)).toEqual({ available: false });
  });

  it('is unavailable for a daily key dated after a lowered end date', async () => {
    const { reminders, r, byDate, sql } = await ready();
    await sql(`UPDATE custom_reminders SET ends_on = '2026-12-10' WHERE id = ?`, [r.id]);
    expect(await reminders.checkSource(byDate('2026-12-11').id)).toEqual({ available: false });
    expect(await reminders.checkSource(byDate('2026-12-10').id)).toMatchObject({
      available: true,
    });
  });
});

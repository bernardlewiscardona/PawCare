import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { createVaccineRepository } from '../vaccines/vaccine-repository';
import {
  CUSTOM_FIRES,
  DOSE_FIRES,
  NEXT_DOSE,
  START,
  VACCINE_FIRES,
  plus,
  setupInbox,
} from './inbox-test-setup';

type Setup = Awaited<ReturnType<typeof setupInbox>>;

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

/** A CONFLICT with `message`, carrying the item as it stands. */
async function expectConflict(p: Promise<unknown>, message: string, id: string): Promise<void> {
  const e = await rejection(p);
  expect([e.code, e.message]).toEqual([ErrorCode.CONFLICT, message]);
  expect((e.details as { current: { id: string } }).current.id).toBe(id);
}

const ALREADY_DONE = 'This reminder is already done.';
const NO_LONGER = 'This reminder is no longer available.';
const NEXT_DUE = "The next reminder is due before then, so this one can't be snoozed.";
const ALREADY_SNOOZED = 'This reminder was already snoozed. Snooze the newer one instead.';
const NOT_AGAIN = "This reminder can't be snoozed again.";

/** The next day's 15:00 Manila alert of a daily custom reminder that starts on 3 Dec. */
const NEXT_DAY_FIRES = '2026-12-04T07:00:00.000Z';

/** A daily custom reminder at 15:00 Manila from 3 Dec, fired and delivered at CUSTOM_FIRES + 1. */
async function firedDaily(t: Setup) {
  const reminder = await t.customReminders.create({
    petId: t.pet.id,
    title: 'Brush teeth',
    startDate: '2026-12-03',
    startTime: '15:00',
    recurrence: 'DAILY',
  });
  await t.pass(START);
  await t.pass(plus(CUSTOM_FIRES, 1));
  const occ = await t.occurrenceFor(reminder.id, CUSTOM_FIRES);
  expect(occ.state).toBe('AVAILABLE');
  return { reminder, occ };
}

const schedule = (t: Setup, occurrenceId: string) =>
  t.db.read(
    async (c) =>
      (await c.get<{ id: string; schedule_version: number }>(
        `SELECT s.id, s.schedule_version FROM reminder_schedules s
           JOIN reminder_occurrences o ON o.owner_id = s.owner_id AND o.schedule_id = s.id
          WHERE o.id = ?`,
        [occurrenceId],
      ))!,
  );

/** The schedule version an occurrence row belongs to. */
const versionOf = (t: Setup, id: string) =>
  t.db.read(
    async (c) =>
      (await c.get<{ schedule_version: number }>(
        'SELECT schedule_version FROM reminder_occurrences WHERE id = ?',
        [id],
      ))!.schedule_version,
  );

/**
 * A follow-up carried into schedule version 2: still pending and shown as `snoozedUntil`, then
 * delivered a minute after its trigger.
 */
async function expectCarried(
  t: Setup,
  itemId: string,
  followUp: { id: string; triggerAt: string },
  now: string,
): Promise<void> {
  expect((await t.occurrence(followUp.id)).state).toBe('PENDING');
  expect((await schedule(t, itemId)).schedule_version).toBe(2);
  expect(await versionOf(t, followUp.id)).toBe(2);
  const page = await t.inboxAt(now).list();
  expect(page.data.find((i) => i.id === itemId)?.snoozedUntil).toBe(followUp.triggerAt);

  const delivered = plus(followUp.triggerAt, 1);
  await t.pass(delivered);
  expect(await t.occurrence(followUp.id)).toMatchObject({
    state: 'AVAILABLE',
    available_at: delivered,
  });
}

/** What a refused snooze must leave as it was. */
const inboxSnapshot = (t: Setup) =>
  t.db.read(async (c) => ({
    occurrences: await c.all('SELECT * FROM reminder_occurrences ORDER BY id'),
    changes: await c.all('SELECT * FROM change_log ORDER BY rowid'),
  }));

/** The care the inbox must never touch. */
const careSnapshot = (t: Setup) =>
  t.db.read(async (c) => {
    const out: Record<string, unknown[]> = {};
    for (const table of [
      'care_records',
      'dose_logs',
      'dose_occurrences',
      'vaccine_due_items',
      'custom_reminders',
      'prescriptions',
    ]) {
      out[table] = await c.all(`SELECT * FROM ${table} ORDER BY rowid`);
    }
    return out;
  });

describe('inbox: snooze', () => {
  it('schedules one follow-up 15 minutes later and marks the original read', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const now = plus(CUSTOM_FIRES, 3);
    const triggerAt = plus(now, 15);

    const result = await t.inboxAt(now).snooze(occ.id);
    expect(result).toEqual({ id: expect.any(String), triggerAt });

    const followUp = await t.occurrence(result.id);
    const { schedule_version } = await schedule(t, occ.id);
    expect(followUp).toMatchObject({
      owner_id: t.ownerId,
      schedule_id: occ.schedule_id,
      occurrence_key: `${occ.occurrence_key}~snooze:1`,
      dose_occurrence_id: null,
      trigger_at_utc: triggerAt,
      state: 'PENDING',
      available_at: null,
      read_at: null,
      dismissed_at: null,
      custom_done_at: null,
      snoozed_from_id: occ.id,
    });
    expect(
      await t.db.read((c) =>
        c.get<{ schedule_version: number }>(
          'SELECT schedule_version FROM reminder_occurrences WHERE id = ?',
          [result.id],
        ),
      ),
    ).toEqual({ schedule_version });
    expect((await t.occurrence(occ.id)).read_at).toBe(now);

    const page = await t.inboxAt(now).list();
    expect(page.data.map((i) => [i.id, i.snoozedUntil, i.readAt])).toEqual([
      [occ.id, triggerAt, now],
    ]);

    expect(await t.occurrenceChanges()).toEqual([
      {
        entity_id: result.id,
        entity_version: 1,
        action: 'reminder_occurrence.snoozed',
        fields: '["snoozedFromId","triggerAt"]',
      },
      {
        entity_id: occ.id,
        entity_version: 1,
        action: 'reminder_occurrence.read',
        fields: '["readAt"]',
      },
    ]);
  });

  it('keeps an earlier readAt and logs no read', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const opened = plus(CUSTOM_FIRES, 2);
    await t.inboxAt(opened).open(occ.id);

    const result = await t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id);
    expect((await t.occurrence(occ.id)).read_at).toBe(opened);
    expect((await t.occurrenceChanges()).map((c) => [c.entity_id, c.action])).toEqual([
      [occ.id, 'reminder_occurrence.read'],
      [result.id, 'reminder_occurrence.snoozed'],
    ]);
  });

  it('returns the same follow-up for repeated taps', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const first = await t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id);
    const changes = await t.occurrenceChanges();

    const second = await t.inboxAt(plus(CUSTOM_FIRES, 4)).snooze(occ.id);
    expect(second).toEqual(first);
    const followUps = await t.db.read((c) =>
      c.all('SELECT id FROM reminder_occurrences WHERE snoozed_from_id = ?', [occ.id]),
    );
    expect(followUps).toEqual([{ id: first.id }]);
    expect(await t.occurrenceChanges()).toEqual(changes);
  });

  it('refuses once the follow-up fired or was canceled', async () => {
    // Fired: the follow-up is its own inbox item now.
    const f = await setupInbox();
    const fired = await f.firedCustom();
    const snoozed = await f.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(fired.occ.id);
    await f.pass(plus(CUSTOM_FIRES, 19));
    expect((await f.occurrence(snoozed.id)).state).toBe('AVAILABLE');
    await expectConflict(
      f.inboxAt(plus(CUSTOM_FIRES, 20)).snooze(fired.occ.id),
      ALREADY_SNOOZED,
      fired.occ.id,
    );

    // Canceled: the reminder was turned off and on again while the follow-up was pending.
    const c = await setupInbox();
    const custom = await c.firedCustom();
    const followUp = await c.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(custom.occ.id);
    const off = await c
      .customRemindersAt(plus(CUSTOM_FIRES, 4))
      .setEnabled({ id: custom.reminder.id, version: custom.reminder.version, enabled: false });
    await c.pass(plus(CUSTOM_FIRES, 5));
    expect((await c.occurrence(followUp.id)).state).toBe('CANCELED');
    await c
      .customRemindersAt(plus(CUSTOM_FIRES, 6))
      .setEnabled({ id: custom.reminder.id, version: off.version, enabled: true });
    await c.pass(plus(CUSTOM_FIRES, 7));
    await expectConflict(
      c.inboxAt(plus(CUSTOM_FIRES, 8)).snooze(custom.occ.id),
      NOT_AGAIN,
      custom.occ.id,
    );
  });

  it('snoozes a follow-up into a chain', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const first = await t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id);
    await t.pass(plus(CUSTOM_FIRES, 19));

    const second = await t.inboxAt(plus(CUSTOM_FIRES, 20)).snooze(first.id);
    expect(second.triggerAt).toBe(plus(CUSTOM_FIRES, 35));
    expect(await t.occurrence(second.id)).toMatchObject({
      schedule_id: occ.schedule_id,
      occurrence_key: `${occ.occurrence_key}~snooze:2`,
      snoozed_from_id: first.id,
      state: 'PENDING',
    });
    expect((await t.occurrence(first.id)).read_at).toBe(plus(CUSTOM_FIRES, 20));

    await t.pass(plus(CUSTOM_FIRES, 36));
    expect((await t.occurrence(second.id)).state).toBe('AVAILABLE');
  });

  it('keeps the follow-up of an item from an older schedule version', async () => {
    const t = await setupInbox();
    const { reminder, occ } = await firedDaily(t);
    expect((await schedule(t, occ.id)).schedule_version).toBe(1);

    // 16:00 from now on: tomorrow's pending alerts move, so the schedule takes a new version.
    await t
      .customRemindersAt(plus(CUSTOM_FIRES, 2))
      .update({ id: reminder.id, version: reminder.version, startTime: '16:00' });
    await t.pass(plus(CUSTOM_FIRES, 3));
    expect((await schedule(t, occ.id)).schedule_version).toBe(2);
    expect((await t.occurrence(occ.id)).state).toBe('AVAILABLE');

    const followUp = await t.inboxAt(plus(CUSTOM_FIRES, 4)).snooze(occ.id);
    expect(await versionOf(t, followUp.id)).toBe(2);

    await t.pass(plus(CUSTOM_FIRES, 10));
    expect((await t.occurrence(followUp.id)).state).toBe('PENDING');
    await t.pass(plus(CUSTOM_FIRES, 20));
    expect(await t.occurrence(followUp.id)).toMatchObject({
      state: 'AVAILABLE',
      available_at: plus(CUSTOM_FIRES, 20),
    });
  });

  it('carries a follow-up snoozed after a time edit but before the pass into the new version', async () => {
    const t = await setupInbox();
    const { reminder, occ } = await firedDaily(t);
    await t
      .customRemindersAt(plus(CUSTOM_FIRES, 2))
      .update({ id: reminder.id, version: reminder.version, startTime: '16:00' });
    const followUp = await t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id);
    expect(await versionOf(t, followUp.id)).toBe(1);

    await t.pass(plus(CUSTOM_FIRES, 4));
    await expectCarried(t, occ.id, followUp, plus(CUSTOM_FIRES, 5));
  });

  it('carries a pending follow-up into the new version when the time is edited later', async () => {
    const t = await setupInbox();
    const { reminder, occ } = await firedDaily(t);
    const followUp = await t.inboxAt(plus(CUSTOM_FIRES, 2)).snooze(occ.id);
    await t.pass(plus(CUSTOM_FIRES, 3));
    expect((await t.occurrence(followUp.id)).state).toBe('PENDING');
    expect(await versionOf(t, followUp.id)).toBe(1);

    await t
      .customRemindersAt(plus(CUSTOM_FIRES, 5))
      .update({ id: reminder.id, version: reminder.version, startTime: '16:00' });
    await t.pass(plus(CUSTOM_FIRES, 6));
    await expectCarried(t, occ.id, followUp, plus(CUSTOM_FIRES, 7));
  });

  it('still cancels a follow-up whose root is no longer wanted after a time edit', async () => {
    // Turned off as well: the source wants nothing, so step 4 cancels the follow-up.
    const off = await setupInbox();
    const daily = await firedDaily(off);
    const offFollowUp = await off.inboxAt(plus(CUSTOM_FIRES, 2)).snooze(daily.occ.id);
    const edited = await off
      .customRemindersAt(plus(CUSTOM_FIRES, 3))
      .update({ id: daily.reminder.id, version: daily.reminder.version, startTime: '16:00' });
    await off
      .customRemindersAt(plus(CUSTOM_FIRES, 4))
      .setEnabled({ id: edited.id, version: edited.version, enabled: false });
    await off.pass(plus(CUSTOM_FIRES, 5));
    expect((await off.occurrence(offFollowUp.id)).state).toBe('CANCELED');
    const page = await off.inboxAt(plus(CUSTOM_FIRES, 5)).list();
    expect(page.data.find((i) => i.id === daily.occ.id)?.snoozedUntil).toBeNull();

    // A root outside the source's window while the schedule moves: left behind and canceled.
    const t = await setupInbox();
    const { reminder, occ } = await firedDaily(t);
    const followUp = await t.inboxAt(plus(CUSTOM_FIRES, 2)).snooze(occ.id);
    await t.sql('UPDATE reminder_occurrences SET occurrence_key = ? WHERE id = ?', [
      `custom:${reminder.id}:2026-11-01~snooze:1`,
      followUp.id,
    ]);
    await t
      .customRemindersAt(plus(CUSTOM_FIRES, 3))
      .update({ id: reminder.id, version: reminder.version, startTime: '16:00' });
    await t.pass(plus(CUSTOM_FIRES, 4));
    expect((await schedule(t, occ.id)).schedule_version).toBe(2);
    expect(await versionOf(t, followUp.id)).toBe(1);
    expect((await t.occurrence(followUp.id)).state).toBe('CANCELED');
  });

  it('refuses when the next reminder is due first', async () => {
    const t = await setupInbox();
    const { occ } = await firedDaily(t);
    await expectConflict(t.inboxAt(plus(NEXT_DAY_FIRES, -15)).snooze(occ.id), NEXT_DUE, occ.id);
    const allowed = await t.inboxAt(plus(NEXT_DAY_FIRES, -16)).snooze(occ.id);
    expect(allowed.triggerAt).toBe(plus(NEXT_DAY_FIRES, -1));

    const d = await setupInbox();
    const dose = await d.firedDose();
    await expectConflict(
      d.inboxAt(plus(NEXT_DOSE, -10)).snooze(dose.occ.id),
      NEXT_DUE,
      dose.occ.id,
    );
    await expectConflict(
      d.inboxAt(plus(NEXT_DOSE, -15)).snooze(dose.occ.id),
      NEXT_DUE,
      dose.occ.id,
    );
    const doseFollowUp = await d.inboxAt(plus(NEXT_DOSE, -16)).snooze(dose.occ.id);
    expect(await d.occurrence(doseFollowUp.id)).toMatchObject({
      trigger_at_utc: plus(NEXT_DOSE, -1),
      dose_occurrence_id: dose.occ.dose_occurrence_id,
    });
  });

  it('refuses when the source no longer wants it', async () => {
    // A logged dose: it still opens, but there is nothing left to remind about.
    const d = await setupInbox();
    const dose = await d.firedDose();
    await d
      .dosesAt(plus(DOSE_FIRES, 2))
      .log({ doseId: dose.occ.dose_occurrence_id!, status: 'TAKEN' });
    await expectConflict(
      d.inboxAt(plus(DOSE_FIRES, 3)).snooze(dose.occ.id),
      NO_LONGER,
      dose.occ.id,
    );

    // A custom reminder the owner turned off.
    const c = await setupInbox();
    const custom = await c.firedCustom();
    await c
      .customRemindersAt(plus(CUSTOM_FIRES, 2))
      .setEnabled({ id: custom.reminder.id, version: custom.reminder.version, enabled: false });
    await expectConflict(
      c.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(custom.occ.id),
      NO_LONGER,
      custom.occ.id,
    );

    // A vaccine due item fulfilled by a new vaccination.
    const v = await setupInbox();
    const vaccine = await v.firedVaccine();
    await createVaccineRepository(v.db, v.clock(plus(VACCINE_FIRES, 2)), v.ownerId).create({
      petId: v.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-12-03',
      fulfillsDueItemId: vaccine.vaccination.nextDue!.id,
    });
    await expectConflict(
      v.inboxAt(plus(VACCINE_FIRES, 3)).snooze(vaccine.occ.id),
      NO_LONGER,
      vaccine.occ.id,
    );

    // A schedule that takes no new reminders (disabled, or held off by an archive).
    for (const column of ['enabled = 0', 'suppressed_by_archive = 1']) {
      const s = await setupInbox();
      const other = await s.firedVaccine();
      await s.db.write(['reminder_schedules'], (conn) =>
        conn.run(`UPDATE reminder_schedules SET ${column} WHERE id = ?`, [other.occ.schedule_id]),
      );
      await expectConflict(
        s.inboxAt(plus(VACCINE_FIRES, 3)).snooze(other.occ.id),
        NO_LONGER,
        other.occ.id,
      );
    }
  });

  it('refuses a done custom reminder', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    await t.sql('UPDATE reminder_occurrences SET custom_done_at = ? WHERE id = ?', [
      plus(CUSTOM_FIRES, 2),
      occ.id,
    ]);
    await expectConflict(t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id), ALREADY_DONE, occ.id);
  });

  it("is not found for pending, unknown, malformed, another owner's or an archived pet's IDs", async () => {
    const t = await setupInbox();
    const pending = await (await t.addCustom({ startTime: '18:00' })).row();
    expect(pending.state).toBe('PENDING');
    const { occ } = await t.firedCustom();
    const stranger = await t.addStrangerItem();
    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 3));

    const ids: unknown[] = [
      pending.id,
      '01900000-0000-7000-8000-0000000000ff',
      'nope',
      '',
      undefined,
      42,
      stranger,
    ];
    for (const id of ids) {
      const e = await rejection(inbox.snooze(id as string));
      expect([e.code, e.message, e.details]).toEqual([ErrorCode.NOT_FOUND, 'Not found', null]);
    }

    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [plus(CUSTOM_FIRES, 2), t.pet.id]);
    const e = await rejection(inbox.snooze(occ.id));
    expect([e.code, e.message, e.details]).toEqual([ErrorCode.NOT_FOUND, 'Not found', null]);
  });

  it('allows snoozing a dismissed item', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    await t.sql('UPDATE reminder_occurrences SET dismissed_at = ? WHERE id = ?', [
      plus(CUSTOM_FIRES, 2),
      occ.id,
    ]);

    const followUp = await t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id);
    expect((await t.occurrence(followUp.id)).dismissed_at).toBeNull();
    await t.pass(plus(CUSTOM_FIRES, 19));
    const page = await t.inboxAt(plus(CUSTOM_FIRES, 19)).list();
    expect(page.data.map((i) => i.id)).toEqual([followUp.id]);
  });

  it('never changes care', async () => {
    const t = await setupInbox();
    const vaccine = await t.addVaccine();
    const custom = await t.addCustom();
    const dose = await t.addDose();
    await t.pass(plus(DOSE_FIRES, 1));
    const before = await careSnapshot(t);

    const inbox = t.inboxAt(plus(DOSE_FIRES, 2));
    for (const added of [vaccine, custom, dose]) {
      await inbox.snooze((await added.row()).id);
    }
    expect(await careSnapshot(t)).toEqual(before);
  });

  it('writes nothing when refused', async () => {
    const t = await setupInbox();
    const done = await t.firedCustom({ title: 'Done one' });
    await t.sql('UPDATE reminder_occurrences SET custom_done_at = ? WHERE id = ?', [
      plus(CUSTOM_FIRES, 2),
      done.occ.id,
    ]);
    const dose = await t.firedDose();
    await t
      .dosesAt(plus(DOSE_FIRES, 2))
      .log({ doseId: dose.occ.dose_occurrence_id!, status: 'TAKEN' });
    const daily = await firedDaily(t);
    const before = await inboxSnapshot(t);
    expect(
      (before.occurrences as { id: string; read_at: string | null }[]).every(
        (o) => o.read_at === null,
      ),
    ).toBe(true);

    const inbox = t.inboxAt(plus(DOSE_FIRES, 3));
    await expectConflict(inbox.snooze(done.occ.id), ALREADY_DONE, done.occ.id);
    await expectConflict(inbox.snooze(dose.occ.id), NO_LONGER, dose.occ.id);
    await expectConflict(
      t.inboxAt(plus(NEXT_DAY_FIRES, -10)).snooze(daily.occ.id),
      NEXT_DUE,
      daily.occ.id,
    );
    expect(await inboxSnapshot(t)).toEqual(before);
  });
});

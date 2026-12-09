import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import {
  CUSTOM_FIRES,
  DOSE_FIRES,
  START,
  VACCINE_FIRES,
  plus,
  setupInbox,
} from './inbox-test-setup';

type Setup = Awaited<ReturnType<typeof setupInbox>>;

const ONLY_OWN =
  'Only your own reminders can be marked Done. Record this care from its own screen.';
const NEXT_DAY_FIRES = '2026-12-04T07:00:00.000Z';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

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

const inboxSnapshot = (t: Setup) =>
  t.db.read(async (c) => ({
    occurrences: await c.all('SELECT * FROM reminder_occurrences ORDER BY id'),
    changes: await c.all('SELECT * FROM change_log ORDER BY rowid'),
  }));

describe('inbox: markDone', () => {
  it('marks only that custom reminder occurrence done', async () => {
    const t = await setupInbox();
    const reminder = await t.customReminders.create({
      petId: t.pet.id,
      title: 'Brush teeth',
      startDate: '2026-12-03',
      startTime: '15:00',
      recurrence: 'DAILY',
    });
    await t.pass(START);
    await t.pass(plus(CUSTOM_FIRES, 1));
    await t.pass(plus(NEXT_DAY_FIRES, 1));
    const day1 = await t.occurrenceFor(reminder.id, CUSTOM_FIRES);
    const day2 = await t.occurrenceFor(reminder.id, NEXT_DAY_FIRES);
    expect([day1.state, day2.state]).toEqual(['AVAILABLE', 'AVAILABLE']);
    const before = await t.db.read((c) =>
      c.get('SELECT * FROM custom_reminders WHERE id = ?', [reminder.id]),
    );

    const now = plus(NEXT_DAY_FIRES, 5);
    const item = await t.inboxAt(now).markDone(day1.id);
    expect(item).toMatchObject({ id: day1.id, doneAt: now, readAt: now });

    expect(await t.occurrence(day1.id)).toMatchObject({ custom_done_at: now, read_at: now });
    expect(await t.occurrence(day2.id)).toMatchObject({ custom_done_at: null, read_at: null });
    expect(
      await t.db.read((c) => c.get('SELECT * FROM custom_reminders WHERE id = ?', [reminder.id])),
    ).toEqual(before);
    expect(await t.occurrenceChanges()).toEqual([
      {
        entity_id: day1.id,
        entity_version: 1,
        action: 'reminder_occurrence.done',
        fields: '["customDoneAt","readAt"]',
      },
    ]);
  });

  it('logs only customDoneAt when the item was already read', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    await t.inboxAt(plus(CUSTOM_FIRES, 2)).open(occ.id);
    await t.inboxAt(plus(CUSTOM_FIRES, 3)).markDone(occ.id);
    const changes = await t.occurrenceChanges();
    expect(changes.map((c) => [c.action, c.fields])).toEqual([
      ['reminder_occurrence.read', '["readAt"]'],
      ['reminder_occurrence.done', '["customDoneAt"]'],
    ]);
    expect((await t.occurrence(occ.id)).read_at).toBe(plus(CUSTOM_FIRES, 2));
  });

  it('marks the whole snooze chain done and cancels a pending follow-up', async () => {
    // Root fired, snoozed: Done on the root cancels the pending follow-up.
    const a = await setupInbox();
    const root = (await a.firedCustom()).occ;
    const followUp = await a.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(root.id);
    const changesBefore = (await a.occurrenceChanges()).length;
    await a.inboxAt(plus(CUSTOM_FIRES, 4)).markDone(root.id);
    expect((await a.occurrence(followUp.id)).state).toBe('CANCELED');
    expect((await a.occurrence(followUp.id)).custom_done_at).toBeNull();
    expect((await a.occurrence(root.id)).custom_done_at).toBe(plus(CUSTOM_FIRES, 4));
    const added = (await a.occurrenceChanges()).slice(changesBefore);
    expect(added.map((c) => [c.entity_id, c.action, c.fields])).toEqual([
      [root.id, 'reminder_occurrence.done', '["customDoneAt"]'],
    ]);

    // Root fired, follow-up fired: Done on the follow-up marks both.
    const b = await setupInbox();
    const root2 = (await b.firedCustom()).occ;
    const fu = await b.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(root2.id);
    await b.pass(plus(CUSTOM_FIRES, 19));
    expect((await b.occurrence(fu.id)).state).toBe('AVAILABLE');
    const now = plus(CUSTOM_FIRES, 20);
    const item = await b.inboxAt(now).markDone(fu.id);
    expect(item.doneAt).toBe(now);
    expect((await b.occurrence(root2.id)).custom_done_at).toBe(now);
    expect((await b.occurrence(fu.id)).custom_done_at).toBe(now);
    const page = await b.inboxAt(now).list();
    expect(page.data.map((i) => [i.id, i.doneAt])).toEqual([
      [fu.id, now],
      [root2.id, now],
    ]);
  });

  it('returns a done item unchanged', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const first = await t.inboxAt(plus(CUSTOM_FIRES, 2)).markDone(occ.id);
    const snapshot = await inboxSnapshot(t);
    const second = await t.inboxAt(plus(CUSTOM_FIRES, 9)).markDone(occ.id);
    expect(second).toEqual(first);
    expect(await inboxSnapshot(t)).toEqual(snapshot);
  });

  it('refuses Done on vaccine and dose reminders', async () => {
    const v = await setupInbox();
    const vaccine = await v.firedVaccine();
    const d = await setupInbox();
    const dose = await d.firedDose();
    for (const [t, occ, at] of [
      [v, vaccine.occ, VACCINE_FIRES],
      [d, dose.occ, DOSE_FIRES],
    ] as const) {
      const care = await careSnapshot(t);
      const snapshot = await inboxSnapshot(t);
      const e = await rejection(t.inboxAt(plus(at, 5)).markDone(occ.id));
      expect([e.code, e.message]).toEqual([ErrorCode.CONFLICT, ONLY_OWN]);
      expect((e.details as { current: { id: string } }).current.id).toBe(occ.id);
      expect(await careSnapshot(t)).toEqual(care);
      expect(await inboxSnapshot(t)).toEqual(snapshot);
    }
  });

  it('marks a reminder done even after its custom reminder was disabled', async () => {
    const t = await setupInbox();
    const { reminder, occ } = await t.firedCustom();
    await t
      .customRemindersAt(plus(CUSTOM_FIRES, 2))
      .setEnabled({ id: reminder.id, version: reminder.version, enabled: false });
    const now = plus(CUSTOM_FIRES, 3);
    const item = await t.inboxAt(now).markDone(occ.id);
    expect(item.doneAt).toBe(now);
  });
});

describe('inbox: dismiss', () => {
  it('dismisses any reminder without changing care', async () => {
    const t = await setupInbox();
    const custom = (await t.firedCustom()).occ;
    const vaccine = (await t.firedVaccine()).occ;
    const dose = (await t.firedDose()).occ;
    const now = plus(DOSE_FIRES, 30);
    const care = await careSnapshot(t);

    await t.inboxAt(now).open(vaccine.id);
    const changesBefore = (await t.occurrenceChanges()).length;
    for (const occ of [custom, vaccine, dose]) {
      expect(await t.inboxAt(now).dismiss(occ.id)).toBeUndefined();
      expect(await t.occurrence(occ.id)).toMatchObject({ dismissed_at: now, read_at: now });
    }
    expect((await t.inboxAt(now).list()).data).toEqual([]);
    expect(await t.inboxAt(now).unreadCount()).toBe(0);
    expect(await careSnapshot(t)).toEqual(care);

    const added = (await t.occurrenceChanges()).slice(changesBefore);
    const byId = Object.fromEntries(added.map((c) => [c.entity_id, c]));
    expect(added).toHaveLength(3);
    for (const occ of [custom, dose]) {
      expect(byId[occ.id]).toMatchObject({
        action: 'reminder_occurrence.dismissed',
        entity_version: 1,
        fields: '["dismissedAt","readAt"]',
      });
    }
    // The vaccine was read by the open above, so only dismissedAt is new.
    expect(byId[vaccine.id]).toMatchObject({
      action: 'reminder_occurrence.dismissed',
      fields: '["dismissedAt"]',
    });
  });

  it('dismisses twice without a second change', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    await t.inboxAt(plus(CUSTOM_FIRES, 2)).dismiss(occ.id);
    const snapshot = await inboxSnapshot(t);
    await t.inboxAt(plus(CUSTOM_FIRES, 9)).dismiss(occ.id);
    expect(await inboxSnapshot(t)).toEqual(snapshot);
  });

  it('leaves a pending follow-up when its original is dismissed', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const followUp = await t.inboxAt(plus(CUSTOM_FIRES, 3)).snooze(occ.id);
    await t.inboxAt(plus(CUSTOM_FIRES, 4)).dismiss(occ.id);
    expect(await t.occurrence(followUp.id)).toMatchObject({
      state: 'PENDING',
      dismissed_at: null,
    });
    await t.pass(plus(CUSTOM_FIRES, 19));
    expect((await t.inboxAt(plus(CUSTOM_FIRES, 19)).list()).data.map((i) => i.id)).toEqual([
      followUp.id,
    ]);
  });
});

describe('inbox: done and dismiss lookups', () => {
  it("is not found for pending, unknown, malformed, another owner's or an archived pet's IDs", async () => {
    const t = await setupInbox();
    const pending = await (await t.addCustom({ startTime: '18:00' })).row();
    expect(pending.state).toBe('PENDING');
    const { occ } = await t.firedCustom();
    const stranger = await t.addStrangerItem();
    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 3));
    const snapshot = await inboxSnapshot(t);

    const ids: unknown[] = [
      pending.id,
      '01900000-0000-7000-8000-0000000000ff',
      'nope',
      '',
      undefined,
      42,
      stranger,
    ];
    for (const method of ['markDone', 'dismiss'] as const) {
      for (const id of ids) {
        const e = await rejection(inbox[method](id as string));
        expect([e.code, e.message, e.details]).toEqual([ErrorCode.NOT_FOUND, 'Not found', null]);
      }
    }
    expect(await inboxSnapshot(t)).toEqual(snapshot);

    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [plus(CUSTOM_FIRES, 2), t.pet.id]);
    const archivedSnapshot = await inboxSnapshot(t);
    for (const method of ['markDone', 'dismiss'] as const) {
      const e = await rejection(inbox[method](occ.id));
      expect([e.code, e.message, e.details]).toEqual([ErrorCode.NOT_FOUND, 'Not found', null]);
    }
    expect(await inboxSnapshot(t)).toEqual(archivedSnapshot);
  });
});

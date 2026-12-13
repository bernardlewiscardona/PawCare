import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { addOtherOwnerPet } from '../testing/test-data';
import {
  CUSTOM_FIRES,
  DOSE_FIRES,
  NEXT_DOSE,
  START,
  VACCINE_FIRES,
  plus,
  setupInbox,
} from './inbox-test-setup';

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
const LIMIT = ['Choose a page size of 1–100.'];
const CURSOR = ['Use the nextCursor from the previous page.'];

describe('inbox: list', () => {
  it('lists fired reminders newest first with their pet, source and read state', async () => {
    const t = await setupInbox();
    const vaccine = await t.addVaccine();
    const custom = await t.addCustom({ title: 'Buy food' });
    const dose = await t.addDose();
    await t.pass(plus(VACCINE_FIRES, 1));
    await t.pass(plus(CUSTOM_FIRES, 1));
    await t.pass(plus(DOSE_FIRES, 1));

    const page = await t.inboxAt(plus(DOSE_FIRES, 2)).list();
    const common = {
      petId: t.pet.id,
      petName: 'Mochi',
      delayed: false,
      readAt: null,
      doneAt: null,
      snoozedUntil: null,
      snoozedFromId: null,
      stockAlert: null,
    };
    expect(page).toEqual({
      data: [
        {
          ...common,
          id: (await dose.row()).id,
          kind: 'PRESCRIPTION',
          title: 'Apoquel 16 mg',
          triggerAt: DOSE_FIRES,
          availableAt: plus(DOSE_FIRES, 1),
        },
        {
          ...common,
          id: (await custom.row()).id,
          kind: 'CUSTOM',
          title: 'Buy food',
          triggerAt: CUSTOM_FIRES,
          availableAt: plus(CUSTOM_FIRES, 1),
        },
        {
          ...common,
          id: (await vaccine.row()).id,
          kind: 'VACCINE',
          title: 'Rabies',
          triggerAt: VACCINE_FIRES,
          availableAt: plus(VACCINE_FIRES, 1),
        },
      ],
      nextCursor: null,
    });
  });

  it('puts a delayed reminder at the top', async () => {
    const t = await setupInbox();
    const vaccine = await t.addVaccine();
    const custom = await t.addCustom();
    // The custom reminder was handed to the OS, so it reached the inbox on time.
    await t.remindersAt(START).recordHandoffs([(await custom.row()).id]);
    // The vaccine's trigger came first, but it reached the inbox only now, 6.5 hours late.
    await t.pass(plus(CUSTOM_FIRES, 30));

    const { data } = await t.inboxAt(plus(CUSTOM_FIRES, 31)).list();
    expect(data.map((i) => [i.id, i.triggerAt, i.availableAt, i.delayed])).toEqual([
      [(await vaccine.row()).id, VACCINE_FIRES, plus(CUSTOM_FIRES, 30), true],
      [(await custom.row()).id, CUSTOM_FIRES, CUSTOM_FIRES, false],
    ]);
  });

  it('leaves out pending, canceled, suppressed and dismissed reminders', async () => {
    const t = await setupInbox();
    const shown = await t.addCustom({ title: 'Shown', startTime: '09:00' });
    const dismissed = await t.addCustom({ title: 'Dismissed', startTime: '09:00' });
    const off = await t.addCustom({ title: 'Off', startTime: '10:00' });
    const later = await t.addCustom({
      title: 'Later',
      startDate: '2026-12-05',
      startTime: '09:00',
    });
    const dose = await t.addDose();

    const offRepo = t.customRemindersAt(plus(START, 1));
    await offRepo.setEnabled({
      id: off.reminder.id,
      version: off.reminder.version,
      enabled: false,
    });
    await t.pass(plus(START, 2));
    await t.pass(plus(shown.triggerAt, 1));
    await t.sql('UPDATE reminder_occurrences SET dismissed_at = ? WHERE id = ?', [
      plus(shown.triggerAt, 2),
      (await dismissed.row()).id,
    ]);
    // No pass ran until after the next dose was due: the first dose's reminder is suppressed.
    await t.pass(plus(NEXT_DOSE, 1));

    expect((await later.row()).state).toBe('PENDING');
    expect((await off.row()).state).toBe('CANCELED');
    expect((await dose.row()).state).toBe('SUPPRESSED');
    expect(await dismissed.row()).toMatchObject({ state: 'AVAILABLE', read_at: null });

    const nextDose = await t.occurrenceFor(dose.prescription.id, NEXT_DOSE);
    const inbox = t.inboxAt(plus(NEXT_DOSE, 2));
    expect((await inbox.list()).data.map((i) => i.id)).toEqual([
      nextDose.id,
      (await shown.row()).id,
    ]);
    expect(await inbox.unreadCount()).toBe(2);
  });

  it("hides an archived pet's reminders and shows them again after a restore", async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 5));
    expect((await inbox.list()).data.map((i) => i.id)).toEqual([occ.id]);

    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [plus(CUSTOM_FIRES, 2), t.pet.id]);
    expect(await inbox.list()).toEqual({ data: [], nextCursor: null });
    expect(await inbox.unreadCount()).toBe(0);
    // Filtered by the archived pet: its items stay hidden, as in the unfiltered list.
    expect(await inbox.list({ petId: t.pet.id })).toEqual({ data: [], nextCursor: null });

    await t.sql('UPDATE pets SET archived_at = NULL WHERE id = ?', [t.pet.id]);
    expect((await inbox.list()).data.map((i) => i.id)).toEqual([occ.id]);
    expect(await inbox.unreadCount()).toBe(1);
  });

  it('filters by pet', async () => {
    const t = await setupInbox();
    const kiwi = await t.pets.create({ name: 'Kiwi', species: 'DOG' });
    const mochi = await t.addCustom({ title: 'Mochi food' });
    const other = await t.addCustom({ title: 'Kiwi walk', petId: kiwi.id });
    await t.pass(plus(CUSTOM_FIRES, 1));

    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 2));
    const all = await inbox.list();
    expect(all.data).toHaveLength(2);
    expect((await inbox.list({ petId: t.pet.id })).data.map((i) => [i.id, i.petName])).toEqual([
      [(await mochi.row()).id, 'Mochi'],
    ]);
    expect((await inbox.list({ petId: kiwi.id })).data.map((i) => [i.id, i.petName])).toEqual([
      [(await other.row()).id, 'Kiwi'],
    ]);
  });

  it('refuses unknown, malformed and another owner’s pets as customReminders.list does', async () => {
    const t = await setupInbox();
    await t.firedCustom();
    const stranger = await addOtherOwnerPet(t.db);
    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 2));
    for (const petId of [stranger.petId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      const e = await rejection(inbox.list({ petId }));
      expect([e.code, e.message, e.details]).toEqual([ErrorCode.NOT_FOUND, 'Not found', null]);
      expect((await rejection(t.customReminders.list({ petId }))).code).toBe(ErrorCode.NOT_FOUND);
    }
  });

  it('pages with a stable order when items share availableAt', async () => {
    const t = await setupInbox();
    let fires = '';
    for (let i = 0; i < 5; i++) {
      ({ triggerAt: fires } = await t.addCustom({ title: `R${i}`, startTime: '09:00' }));
    }
    await t.pass(plus(fires, 1));

    const inbox = t.inboxAt(plus(fires, 2));
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await inbox.list({ limit: 2, cursor });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(pages.map((p) => p.data.length)).toEqual([2, 2, 1]);
    expect(pages.map((p) => p.nextCursor)).toEqual([
      pages[0]!.data[1]!.id,
      pages[1]!.data[1]!.id,
      null,
    ]);
    const ids = pages.flatMap((p) => p.data.map((i) => i.id));
    expect(new Set(ids).size).toBe(5);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(new Set(pages.flatMap((p) => p.data.map((i) => i.availableAt)))).toEqual(
      new Set([plus(fires, 1)]),
    );
  });

  it('rejects bad limits and cursors', async () => {
    const t = await setupInbox();
    const stranger = await t.addStrangerItem();
    const inbox = t.inboxAt(START);
    for (const limit of [0, 101, 1.5]) {
      const e = await rejection(inbox.list({ limit }));
      expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(e)).toEqual({ limit: LIMIT });
    }
    for (const cursor of ['nope', '01900000-0000-7000-8000-0000000000ff', stranger]) {
      const e = await rejection(inbox.list({ cursor }));
      expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(e)).toEqual({ cursor: CURSOR });
    }
  });

  it('counts unread items the way the list shows them', async () => {
    const t = await setupInbox();
    const kiwi = await t.pets.create({ name: 'Kiwi', species: 'DOG' });
    const a = await t.addCustom({ title: 'A' });
    const b = await t.addCustom({ title: 'B' });
    const c = await t.addCustom({ title: 'C' });
    await t.addCustom({ title: 'D', petId: kiwi.id });
    await t.pass(plus(CUSTOM_FIRES, 1));

    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 2));
    expect(await inbox.unreadCount()).toBe(4);
    await inbox.open((await a.row()).id);
    await t.sql('UPDATE reminder_occurrences SET dismissed_at = ? WHERE id = ?', [
      plus(CUSTOM_FIRES, 2),
      (await b.row()).id,
    ]);
    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [plus(CUSTOM_FIRES, 2), kiwi.id]);

    const { data } = await inbox.list();
    expect(data.map((i) => i.id).sort()).toEqual([(await a.row()).id, (await c.row()).id].sort());
    expect(await inbox.unreadCount()).toBe(data.filter((i) => i.readAt === null).length);
    expect(await inbox.unreadCount()).toBe(1);
  });

  it('shows another owner nothing', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    await t.addStrangerItem();
    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 2));
    expect((await inbox.list()).data.map((i) => i.id)).toEqual([occ.id]);
    expect(await inbox.unreadCount()).toBe(1);
  });
});

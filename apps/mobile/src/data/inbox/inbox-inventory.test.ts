import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { archivePet, ledgerCounts } from '../inventory/inventory-test-setup';
import { INVENTORY_DONE_MESSAGE } from './inbox-repository';
import { START, SUPPLY_FIRES, plus, setupInbox } from './inbox-test-setup';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

const LATER = plus(SUPPLY_FIRES, 2);

describe('inbox: supply reminders (RM-02-IN)', () => {
  it('lists a supply item with no pet', async () => {
    const t = await setupInbox();
    const { item, occ } = await t.firedSupply();
    expect((await t.inboxAt(LATER).list()).data).toEqual([
      {
        id: occ.id,
        kind: 'INVENTORY',
        petId: null,
        petName: null,
        title: 'Heartworm chews',
        triggerAt: SUPPLY_FIRES,
        availableAt: plus(SUPPLY_FIRES, 1),
        delayed: false,
        readAt: null,
        doneAt: null,
        snoozedUntil: null,
        snoozedFromId: null,
        stockAlert: { type: 'LOW_STOCK', itemId: item.id, expiresOn: null },
      },
    ]);
  });

  it('gives batch alerts their expiry date', async () => {
    const t = await setupInbox();
    const item = await t.inventory.create({ name: 'Wet food', category: 'FOOD', unit: 'GRAM' });
    await t.inventory.restock({ itemId: item.id, quantity: 400, expiresOn: '2026-12-08' });
    await t.pass(START);
    await t.pass(plus(SUPPLY_FIRES, 1));
    expect((await t.inboxAt(LATER).list()).data).toMatchObject([
      {
        kind: 'INVENTORY',
        stockAlert: { type: 'EXPIRING', itemId: item.id, expiresOn: '2026-12-08' },
      },
    ]);
  });

  it("leaves supply items out of a pet's filter, not out of the count", async () => {
    const t = await setupInbox();
    await t.firedSupply();
    const inbox = t.inboxAt(LATER);
    expect((await inbox.list({ petId: t.pet.id })).data).toEqual([]);
    expect(await inbox.unreadCount()).toBe(1);
  });

  it('opens and marks it read', async () => {
    const t = await setupInbox();
    const { item, occ } = await t.firedSupply();
    const opened = await t.inboxAt(LATER).open(occ.id);
    expect(opened.item).toMatchObject({ id: occ.id, readAt: LATER });
    expect(opened.source).toEqual({ available: true, kind: 'INVENTORY', itemId: item.id });
    expect(await t.occurrenceChanges()).toMatchObject([
      { entity_id: occ.id, action: 'reminder_occurrence.read' },
    ]);
  });

  it('still opens the supply after the alert resolved', async () => {
    const t = await setupInbox();
    const { item, occ } = await t.firedSupply();
    await t.inventory.restock({ itemId: item.id, quantity: 5 });
    await t.pass(plus(SUPPLY_FIRES, 1));
    const opened = await t.inboxAt(LATER).open(occ.id);
    expect(opened.item).toMatchObject({ id: occ.id });
    expect(opened.source).toEqual({ available: true, kind: 'INVENTORY', itemId: item.id });
  });

  it('snoozes while the alert is open', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedSupply();
    expect(await t.inboxAt(LATER).snooze(occ.id)).toMatchObject({ triggerAt: plus(LATER, 15) });
  });

  it('refuses a snooze once the alert resolved', async () => {
    const t = await setupInbox();
    const { item, occ } = await t.firedSupply();
    await t.inventory.restock({ itemId: item.id, quantity: 5 });
    const e = await rejection(t.inboxAt(LATER).snooze(occ.id));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe('This reminder is no longer available.');
  });

  it('refuses a snooze once the date has resolved the alert, before any pass', async () => {
    const t = await setupInbox();
    const item = await t.inventory.create({ name: 'Wet food', category: 'FOOD', unit: 'GRAM' });
    await t.inventory.restock({ itemId: item.id, quantity: 400, expiresOn: '2026-12-03' });
    await t.pass(START);
    await t.pass(plus(SUPPLY_FIRES, 1));
    const occ = await t.occurrenceForSupply(item.id);
    // 00:10 on 4 Dec in Manila: the batch has expired, so its expiring alert no longer holds.
    const e = await rejection(t.inboxAt('2026-12-03T16:10:00.000Z').snooze(occ.id));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe('This reminder is no longer available.');
  });

  it('cancels a pending follow-up once the alert resolves', async () => {
    const t = await setupInbox();
    const { item, occ } = await t.firedSupply();
    const followUp = await t.inboxAt(LATER).snooze(occ.id);
    await t.inventory.restock({ itemId: item.id, quantity: 5 });
    await t.pass(plus(LATER, 1));
    expect((await t.occurrence(followUp.id)).state).toBe('CANCELED');
  });

  it('refuses Mark done', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedSupply();
    const e = await rejection(t.inboxAt(LATER).markDone(occ.id));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(INVENTORY_DONE_MESSAGE);
    expect(INVENTORY_DONE_MESSAGE).toBe('Record a use or restock from the supply.');
  });

  it('dismisses it', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedSupply();
    await t.inboxAt(LATER).dismiss(occ.id);
    expect((await t.inboxAt(LATER).list()).data).toEqual([]);
  });

  it('never changes stock', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedSupply();
    const ledger = async () => {
      const { change_log: _, ...rest } = await ledgerCounts(t.db);
      return rest;
    };
    const before = await ledger();
    const inbox = t.inboxAt(LATER);
    await inbox.open(occ.id);
    await inbox.snooze(occ.id);
    await rejection(inbox.markDone(occ.id));
    await inbox.dismiss(occ.id);
    expect(await ledger()).toEqual(before);
  });

  it('an archived supply hides its items', async () => {
    const t = await setupInbox();
    const { item, occ } = await t.firedSupply({ initialQuantity: 0, lowStockThreshold: 0 });
    await t.inventory.archive({ id: item.id, version: item.version });
    const inbox = t.inboxAt(LATER);
    expect((await inbox.list()).data).toEqual([]);
    expect(await inbox.unreadCount()).toBe(0);
    expect(await inbox.open(occ.id)).toEqual({ item: null, source: { available: false } });
    expect((await rejection(inbox.dismiss(occ.id))).code).toBe(ErrorCode.NOT_FOUND);
  });

  it("an archived pet doesn't hide supply items", async () => {
    const t = await setupInbox();
    const { occ } = await t.firedSupply();
    await archivePet(t.db, t.pet.id);
    expect((await t.inboxAt(LATER).list()).data).toMatchObject([{ id: occ.id }]);
  });

  it("shows the supply's current name", async () => {
    const t = await setupInbox();
    const { item } = await t.firedSupply();
    await t.inventory.update({ id: item.id, version: item.version, name: 'Chews' });
    expect((await t.inboxAt(LATER).list()).data).toMatchObject([{ title: 'Chews' }]);
  });
});

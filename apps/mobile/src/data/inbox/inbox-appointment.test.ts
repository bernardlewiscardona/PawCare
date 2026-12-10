import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { createAppointmentRepository } from '../appointments/appointment-repository';
import { DataError } from '../errors';
import { APPOINTMENT_FIRES, APPOINTMENT_STARTS, plus, setupInbox } from './inbox-test-setup';

const STARTS_BEFORE = "The visit starts before then, so this reminder can't be snoozed.";

async function rejection(p: Promise<unknown>): Promise<DataError> {
  const error = await p.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DataError);
  return error as DataError;
}

const AFTER = plus(APPOINTMENT_FIRES, 1);

describe('inbox: appointment reminders', () => {
  it('lists a delivered visit reminder with the visit title, unread', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedAppointment();
    const inbox = t.inboxAt(AFTER);
    expect((await inbox.list()).data).toMatchObject([
      {
        id: occ.id,
        kind: 'APPOINTMENT',
        title: 'Annual checkup',
        petId: t.pet.id,
        petName: 'Mochi',
        triggerAt: APPOINTMENT_FIRES,
        readAt: null,
        doneAt: null,
      },
    ]);
    expect(await inbox.unreadCount()).toBe(1);
  });

  it('can be dismissed but not marked Done', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedAppointment();
    const inbox = t.inboxAt(AFTER);
    expect((await rejection(inbox.markDone(occ.id))).code).toBe(ErrorCode.CONFLICT);
    await inbox.dismiss(occ.id);
    expect((await inbox.list()).data).toEqual([]);
  });

  it('snoozes for 15 minutes well before the visit', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedAppointment();
    const at = plus(APPOINTMENT_FIRES, 5);
    expect(await t.inboxAt(at).snooze(occ.id)).toMatchObject({ triggerAt: plus(at, 15) });
  });

  it('delivers a snoozed visit reminder before the start', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedAppointment();
    const followUp = await t.inboxAt(AFTER).snooze(occ.id);
    await t.pass(plus(followUp.triggerAt, 1));
    expect(await t.occurrence(followUp.id)).toMatchObject({ state: 'AVAILABLE' });
  });

  it('drops a pending snooze when the visit is canceled', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    const followUp = await t.inboxAt(AFTER).snooze(occ.id);
    await t.appointments.cancel({ id: appointment.id, version: appointment.version });
    await t.pass(plus(AFTER, 1));
    expect(await t.occurrence(followUp.id)).toMatchObject({ state: 'CANCELED' });
  });

  it('drops a pending snooze when the visit moves', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    const followUp = await t.inboxAt(AFTER).snooze(occ.id);
    const newStart = plus(APPOINTMENT_STARTS, 24 * 60);
    await t.sql('UPDATE appointments SET starts_at_utc = ?, ends_at_utc = ? WHERE record_id = ?', [
      newStart,
      plus(newStart, 30),
      appointment.id,
    ]);
    await t.pass(plus(AFTER, 1));
    expect(await t.occurrence(followUp.id)).toMatchObject({ state: 'CANCELED' });
  });

  it.each([
    ['exactly at the start', -15],
    ['after the start', -10],
  ])('refuses a snooze that would land %s', async (_, minutes) => {
    const t = await setupInbox();
    const { occ } = await t.firedAppointment();
    const error = await rejection(t.inboxAt(plus(APPOINTMENT_STARTS, minutes)).snooze(occ.id));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(STARTS_BEFORE);
  });

  it('refuses a snooze once the visit has started', async () => {
    const t = await setupInbox();
    const { occ } = await t.firedAppointment();
    const error = await rejection(t.inboxAt(plus(APPOINTMENT_STARTS, 5)).snooze(occ.id));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe(STARTS_BEFORE);
  });

  it('refuses a snooze once the visit is canceled', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    await t.appointments.cancel({ id: appointment.id, version: appointment.version });
    const error = await rejection(t.inboxAt(plus(AFTER, 5)).snooze(occ.id));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.message).toBe('This reminder is no longer available.');
  });

  it('opens to the visit while it is Planned, and marks the item read', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    const opened = await t.inboxAt(AFTER).open(occ.id);
    expect(opened.source).toEqual({
      available: true,
      kind: 'APPOINTMENT',
      petId: t.pet.id,
      appointmentId: appointment.id,
    });
    expect(opened.item?.readAt).not.toBeNull();
  });

  it('opens to the visit when its notification is tapped after the start', async () => {
    // The OS showed the reminder; the app first runs at the clinic, after the visit started.
    const t = await setupInbox();
    const { appointment, row } = await t.addAppointment();
    const { id } = await row();
    const opened = await t.inboxAt(plus(APPOINTMENT_STARTS, 5)).open(id);
    expect(opened.source).toEqual({
      available: true,
      kind: 'APPOINTMENT',
      petId: t.pet.id,
      appointmentId: appointment.id,
    });
  });

  it('opens as unavailable once the visit is canceled', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    await t.appointments.cancel({ id: appointment.id, version: appointment.version });
    expect((await t.inboxAt(AFTER).open(occ.id)).source).toEqual({ available: false });
  });

  it('keeps a delivered reminder in the inbox after the visit is canceled', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    await t.appointments.cancel({ id: appointment.id, version: appointment.version });
    const inbox = t.inboxAt(AFTER);
    expect((await inbox.list()).data.map((item) => item.id)).toEqual([occ.id]);
    expect((await inbox.open(occ.id)).source).toEqual({ available: false });
  });

  it('keeps a delivered reminder in the inbox after an outcome, opening as unavailable', async () => {
    const t = await setupInbox();
    const { occ, appointment } = await t.firedAppointment();
    const after = plus(APPOINTMENT_STARTS, 60);
    // While Planned it still opens after the start, so the owner can record what happened.
    expect((await t.inboxAt(after).open(occ.id)).source).toMatchObject({ available: true });
    const appointments = createAppointmentRepository(
      t.db,
      { ...t.deps, now: () => new Date(after) },
      t.ownerId,
    );
    await appointments.recordOutcome({
      id: appointment.id,
      version: appointment.version,
      outcome: 'COMPLETED',
    });
    const inbox = t.inboxAt(after);
    expect((await inbox.list()).data.map((item) => item.id)).toEqual([occ.id]);
    expect((await inbox.open(occ.id)).source).toEqual({ available: false });
  });

  it("hides an archived pet's visit reminder", async () => {
    const t = await setupInbox();
    await t.firedAppointment();
    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [AFTER, t.pet.id]);
    const inbox = t.inboxAt(AFTER);
    expect((await inbox.list()).data).toEqual([]);
    expect(await inbox.unreadCount()).toBe(0);
  });
});

import { describe, expect, it } from 'vitest';
import type { SqlValue } from '../sql';
import { openReadyTestData } from '../testing/test-data';
import { appointmentKey } from './appointment-source';
import { isDelayed } from './reconcile';
import { createRemindersRepository } from './reminders-repository';

const NOW = '2026-12-03T00:00:00.000Z';
const plus = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();

interface Row {
  id: string;
  occurrence_key: string;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
  schedule_version: number;
}

async function setup() {
  const data = await openReadyTestData({ now: new Date(NOW) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const remindersAt = (iso: string) =>
    createRemindersRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);
  const pass = (iso = NOW) => remindersAt(iso).reconcile();
  /** A Planned visit through AP-01 (in UTC), `minutes` after NOW. */
  const visit = async (minutes: number, petId = pet.id) => {
    const start = new Date(plus(NOW, minutes));
    const iso = start.toISOString();
    return data.appointments.create({
      petId,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate: iso.slice(0, 10),
      startTime: iso.slice(11, 16),
      timeZone: 'UTC',
      durationMinutes: 30,
    });
  };
  const sql = (query: string, params: SqlValue[]) =>
    data.db.write(['appointments', 'pets', 'care_records', 'reminder_occurrences'], (c) =>
      c.run(query, params),
    );
  /** Every occurrence of a visit's reminders, newest version first. */
  const rows = (recordId: string) =>
    data.db.read((c) =>
      c.all<Row>(
        `SELECT o.id, o.occurrence_key, o.trigger_at_utc, o.state, o.available_at, o.schedule_version
           FROM reminder_occurrences o
           JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
          WHERE s.care_record_id = ? AND s.care_record_kind = 'APPOINTMENT'
          ORDER BY o.schedule_version DESC, o.trigger_at_utc`,
        [recordId],
      ),
    );
  const pending = async (recordId: string) =>
    (await rows(recordId)).filter((r) => r.state === 'PENDING');
  const useLead = async (appointmentLeadMinutes: 60 | 1440) => {
    const { version } = await data.reminderPreferences.get();
    await data.reminderPreferences.update({ version, appointmentLeadMinutes });
  };
  return { ...data, pet, remindersAt, pass, visit, sql, rows, pending, useLead };
}

describe('appointment reminders in the reminder pass', () => {
  it('stores one pending reminder a day before the visit', async () => {
    const { visit, pass, pending } = await setup();
    const v = await visit(48 * 60);
    await pass();
    expect(await pending(v.id)).toMatchObject([
      { occurrence_key: appointmentKey(v.id, v.startsAt), trigger_at_utc: plus(v.startsAt, -1440) },
    ]);
  });

  it('retires the reminder when the visit is canceled, and adds none', async () => {
    const { visit, pass, rows, pending, appointments } = await setup();
    const v = await visit(48 * 60);
    await pass();
    await appointments.cancel({ id: v.id, version: v.version });
    await pass();
    expect((await rows(v.id)).map((r) => r.state)).toEqual(['CANCELED']);
    expect(await pending(v.id)).toEqual([]);
  });

  it('retires the reminder when the pet is archived', async () => {
    const { visit, pass, pending, sql, pet } = await setup();
    const v = await visit(48 * 60);
    await pass();
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, pet.id]);
    await pass();
    expect(await pending(v.id)).toEqual([]);
  });

  it("leaves the pet's other visit reminded when one is canceled", async () => {
    const { visit, pass, pending, appointments } = await setup();
    const canceled = await visit(48 * 60);
    const kept = await visit(72 * 60);
    await pass();
    await appointments.cancel({ id: canceled.id, version: canceled.version });
    await pass();
    expect(await pending(canceled.id)).toEqual([]);
    expect(await pending(kept.id)).toMatchObject([{ trigger_at_utc: plus(kept.startsAt, -1440) }]);
  });

  it('delivers a missed reminder late, labelled delayed, before the visit starts', async () => {
    const { visit, pass, rows } = await setup();
    const v = await visit(48 * 60);
    await pass();
    const trigger = plus(v.startsAt, -1440);
    await pass(plus(trigger, 20));
    const [row] = await rows(v.id);
    expect(row).toMatchObject({ state: 'AVAILABLE', trigger_at_utc: trigger });
    expect(isDelayed(row!.trigger_at_utc, row!.available_at!)).toBe(true);
  });

  it('never shows a reminder whose visit started while the phone was off', async () => {
    const { visit, pass, rows, useLead } = await setup();
    await useLead(60);
    const v = await visit(48 * 60);
    await pass();
    const trigger = plus(v.startsAt, -60);
    await pass(plus(trigger, 120));
    await pass(plus(trigger, 180));
    const states = (await rows(v.id)).map((r) => r.state);
    expect(states).not.toContain('AVAILABLE');
    expect(states).not.toContain('PENDING');
  });

  it('keeps the hour-before reminder when the lead grows to 24 hours on the day', async () => {
    const { visit, pass, pending, useLead } = await setup();
    await useLead(60);
    const v = await visit(5 * 60);
    await pass();
    const [before] = await pending(v.id);
    await useLead(1440);
    await pass();
    const after = await pending(v.id);
    expect(after).toEqual([before]);
    expect(after[0]!.trigger_at_utc).toBe(plus(v.startsAt, -60));
  });

  it('moves the reminder when the lead shrinks to an hour', async () => {
    const { visit, pass, pending, useLead } = await setup();
    const v = await visit(30 * 60);
    await pass();
    await useLead(60);
    await pass();
    expect((await pending(v.id)).map((r) => r.trigger_at_utc)).toEqual([plus(v.startsAt, -60)]);
  });

  it.each([1440, 60] as const)(
    'makes no reminder for a visit under an hour away (lead %i)',
    async (lead) => {
      const { visit, pass, db, useLead } = await setup();
      await useLead(lead);
      const v = await visit(30);
      await expect(pass()).resolves.toBeDefined();
      const schedules = await db.read((c) =>
        c.all('SELECT id FROM reminder_schedules WHERE care_record_id = ?', [v.id]),
      );
      expect(schedules).toEqual([]);
    },
  );

  it('reminds an hour before a visit saved inside the lead time', async () => {
    const { visit, pass, pending } = await setup();
    const v = await visit(3 * 60);
    await pass();
    expect((await pending(v.id)).map((r) => r.trigger_at_utc)).toEqual([plus(v.startsAt, -60)]);
  });

  it('replaces the reminder when the visit moves', async () => {
    const { visit, pass, pending, sql } = await setup();
    const v = await visit(48 * 60);
    await pass();
    const newStart = plus(v.startsAt, 24 * 60);
    await sql('UPDATE appointments SET starts_at_utc = ?, ends_at_utc = ? WHERE record_id = ?', [
      newStart,
      plus(newStart, 30),
      v.id,
    ]);
    await pass();
    expect(await pending(v.id)).toMatchObject([
      { occurrence_key: appointmentKey(v.id, newStart), trigger_at_utc: plus(newStart, -1440) },
    ]);
  });

  it("doesn't move the reminder when the owner changes time zone", async () => {
    const { visit, pass, pending, owner } = await setup();
    const v = await visit(48 * 60);
    await pass();
    const { version } = await owner.get();
    await owner.update({ version, timeZone: 'America/New_York' });
    await pass();
    expect((await pending(v.id)).map((r) => r.trigger_at_utc)).toEqual([plus(v.startsAt, -1440)]);
  });
});

describe('checkSource for appointment reminders', () => {
  /** A visit two days out whose reminder was delivered a minute after it fired. */
  async function delivered() {
    const t = await setup();
    const v = await t.visit(48 * 60);
    await t.pass();
    await t.pass(plus(v.startsAt, -1439));
    const [row] = await t.rows(v.id);
    expect(row!.state).toBe('AVAILABLE');
    return { ...t, v, occurrenceId: row!.id };
  }

  it("points to a pending reminder's visit", async () => {
    const { visit, pass, pending, reminders, pet } = await setup();
    const v = await visit(48 * 60);
    await pass();
    const [row] = await pending(v.id);
    expect(await reminders.checkSource(row!.id)).toEqual({
      available: true,
      kind: 'APPOINTMENT',
      petId: pet.id,
      appointmentId: v.id,
    });
  });

  it('still points to the visit after it starts', async () => {
    const { remindersAt, v, occurrenceId } = await delivered();
    expect(await remindersAt(plus(v.startsAt, 10)).checkSource(occurrenceId)).toMatchObject({
      available: true,
      appointmentId: v.id,
    });
  });

  it.each(['CANCELED', 'COMPLETED', 'MISSED'])(
    'is unavailable once the visit is %s',
    async (status) => {
      const { reminders, sql, v, occurrenceId, ownerId } = await delivered();
      const outcome = status === 'CANCELED' ? [null, null] : [plus(v.startsAt, 60), ownerId];
      await sql(
        'UPDATE appointments SET status = ?, outcome_recorded_at = ?, outcome_actor_id = ? WHERE record_id = ?',
        [status, ...outcome, v.id],
      );
      expect(await reminders.checkSource(occurrenceId)).toEqual({ available: false });
    },
  );

  it('is unavailable once the pet is archived', async () => {
    const { reminders, sql, pet, occurrenceId } = await delivered();
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, pet.id]);
    expect(await reminders.checkSource(occurrenceId)).toEqual({ available: false });
  });

  it('still points to a visit that moved after its reminder was shown', async () => {
    const { reminders, sql, v, occurrenceId, pass } = await delivered();
    const newStart = plus(v.startsAt, 24 * 60);
    await sql('UPDATE appointments SET starts_at_utc = ?, ends_at_utc = ? WHERE record_id = ?', [
      newStart,
      plus(newStart, 30),
      v.id,
    ]);
    await pass(plus(v.startsAt, -1438));
    expect(await reminders.checkSource(occurrenceId)).toMatchObject({
      available: true,
      appointmentId: v.id,
    });
  });

  it('is unavailable for a malformed key', async () => {
    const { reminders, sql, occurrenceId } = await delivered();
    await sql("UPDATE reminder_occurrences SET occurrence_key = 'appointment:x' WHERE id = ?", [
      occurrenceId,
    ]);
    expect(await reminders.checkSource(occurrenceId)).toEqual({ available: false });
  });
});

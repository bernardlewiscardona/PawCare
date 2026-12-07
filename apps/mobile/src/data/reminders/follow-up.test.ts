import { describe, expect, it } from 'vitest';
import { createCustomReminderRepository } from '../custom-reminders/custom-reminder-repository';
import { createDoseRepository } from '../doses/dose-repository';
import type { SqlValue } from '../sql';
import { openReadyTestData } from '../testing/test-data';
import { createVaccineRepository } from '../vaccines/vaccine-repository';
import { followUpKey, SNOOZE_MARK } from './keys';
import { checkSourceIn, createRemindersRepository } from './reminders-repository';

// RM-04: a snooze follow-up is a pending row keyed `{rootKey}~snooze:{n}`. `inbox.snooze` (Task 4)
// writes them; these tests insert them directly.

interface OccurrenceRow {
  id: string;
  occurrence_key: string;
  dose_occurrence_id: string | null;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
  snoozed_from_id: string | null;
}

/** `minutes` after `iso`, as stored. */
const plus = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();

async function setup(start: string) {
  const data = await openReadyTestData({ now: new Date(start) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const clock = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  /** One reminder pass with the clock at `iso`. */
  const pass = (iso: string) =>
    createRemindersRepository(data.db, clock(iso), data.ownerId).reconcile();
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'reminder_occurrences'], (c) => c.run(query, params));
  const occurrence = (id: string) =>
    data.db.read(
      async (c) =>
        (await c.get<OccurrenceRow>('SELECT * FROM reminder_occurrences WHERE id = ?', [id]))!,
    );
  const byKey = (key: string) =>
    data.db.read(
      async (c) =>
        (await c.get<OccurrenceRow>(
          'SELECT * FROM reminder_occurrences WHERE occurrence_key = ? ORDER BY schedule_version DESC',
          [key],
        ))!,
    );
  const followUps = () =>
    data.db.read((c) =>
      c.all<OccurrenceRow>(
        `SELECT * FROM reminder_occurrences WHERE instr(occurrence_key, ?) > 0 ORDER BY id`,
        [SNOOZE_MARK],
      ),
    );
  /** What `inbox.snooze` will write: the parent's follow-up on the schedule's current version. */
  const insertFollowUp = async (parentId: string, triggerIso: string) => {
    const id = data.deps.newId();
    await data.db.write(['reminder_occurrences'], async (c) => {
      const parent = (await c.get<{
        owner_id: string;
        schedule_id: string;
        occurrence_key: string;
        dose_occurrence_id: string | null;
        schedule_version: number;
      }>(
        `SELECT o.owner_id, o.schedule_id, o.occurrence_key, o.dose_occurrence_id,
                s.schedule_version
           FROM reminder_occurrences o
           JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
          WHERE o.id = ?`,
        [parentId],
      ))!;
      const at = plus(triggerIso, -15);
      await c.run(
        `INSERT INTO reminder_occurrences
           (id, owner_id, schedule_id, schedule_version, occurrence_key, dose_occurrence_id,
            trigger_at_utc, state, snoozed_from_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
        [
          id,
          parent.owner_id,
          parent.schedule_id,
          parent.schedule_version,
          followUpKey(parent.occurrence_key),
          parent.dose_occurrence_id,
          triggerIso,
          parentId,
          at,
          at,
        ],
      );
    });
    return id;
  };
  return { ...data, pet, clock, pass, sql, occurrence, byKey, followUps, insertFollowUp };
}

// Custom: Manila (UTC+8). 08:00 local on 8 Dec; a one-off at 09:00 local fires at 01:00Z.
const CUSTOM_START = '2026-12-08T00:00:00.000Z';
const CUSTOM_FIRES = '2026-12-08T01:00:00.000Z';

/** A custom one-off that has fired and reached the inbox. */
async function firedCustom() {
  const t = await setup(CUSTOM_START);
  const r = await t.customReminders.create({
    petId: t.pet.id,
    title: 'Buy food',
    startDate: '2026-12-08',
    startTime: '09:00',
    recurrence: 'NONE',
  });
  await t.pass(CUSTOM_START);
  await t.pass(CUSTOM_FIRES);
  const root = await t.byKey(`custom:${r.id}:2026-12-08T09:00`);
  expect(root.state).toBe('AVAILABLE');
  const setEnabled = async (enabled: boolean, iso: string) => {
    const repo = createCustomReminderRepository(t.db, t.clock(iso), t.ownerId);
    const current = await repo.get(r.id);
    return repo.setEnabled({ id: r.id, version: current.version, enabled });
  };
  return { ...t, r, root, setEnabled };
}

// Doses at 08:00 and 20:00 Manila = 00:00Z and 12:00Z; created at 10:00 Manila on 3 Dec.
const RX_START = '2026-12-03T02:00:00.000Z';
const FIRST_DOSE = '2026-12-03T12:00:00.000Z';
const SECOND_DOSE = '2026-12-04T00:00:00.000Z';

/** A dose reminder that has fired and reached the inbox. */
async function firedDose() {
  const t = await setup(RX_START);
  await t.prescriptions.create({
    petId: t.pet.id,
    medicationName: 'Apoquel 16 mg',
    doseInstructions: '1 tablet with food',
    startsOn: '2026-12-03',
    scheduleMode: 'FIXED_DAILY',
    dailyTimes: ['08:00', '20:00'],
  });
  await t.pass(RX_START);
  const fired = plus(FIRST_DOSE, 1);
  await t.pass(fired);
  const root = await t.db.read(
    async (c) =>
      (await c.get<OccurrenceRow>('SELECT * FROM reminder_occurrences WHERE trigger_at_utc = ?', [
        FIRST_DOSE,
      ]))!,
  );
  expect(root.state).toBe('AVAILABLE');
  return { ...t, root, fired };
}

// Vaccine due 20 Dec: 7 days' lead at 09:00 Manila = 13 Dec 01:00Z.
const VACCINE_START = '2026-12-03T00:00:00.000Z';
const VACCINE_FIRES = '2026-12-13T01:00:00.000Z';

/** A vaccine due reminder that has fired and reached the inbox. */
async function firedVaccine() {
  const t = await setup(VACCINE_START);
  const v = await t.vaccines.create({
    petId: t.pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
    nextDueOn: '2026-12-20',
  });
  await t.pass(VACCINE_START);
  await t.pass(VACCINE_FIRES);
  const root = await t.byKey(`vaccine-due:${v.nextDue!.id}:2026-12-20`);
  expect(root.state).toBe('AVAILABLE');
  return { ...t, v, root };
}

describe('reminder pass: snooze follow-ups', () => {
  it('keeps a follow-up while its root is wanted', async () => {
    const t = await firedCustom();
    const id = await t.insertFollowUp(t.root.id, plus(CUSTOM_FIRES, 15));

    await t.pass(plus(CUSTOM_FIRES, 5));
    expect(await t.occurrence(id)).toMatchObject({ state: 'PENDING', available_at: null });

    await t.pass(plus(CUSTOM_FIRES, 16));
    expect(await t.occurrence(id)).toMatchObject({
      state: 'AVAILABLE',
      available_at: plus(CUSTOM_FIRES, 16),
    });
  });

  it('cancels a follow-up when its custom reminder is disabled', async () => {
    const t = await firedCustom();
    const id = await t.insertFollowUp(t.root.id, plus(CUSTOM_FIRES, 15));
    await t.setEnabled(false, plus(CUSTOM_FIRES, 2));

    await t.pass(plus(CUSTOM_FIRES, 5));
    expect((await t.occurrence(id)).state).toBe('CANCELED');
  });

  it('cancels a follow-up when its dose is logged', async () => {
    const t = await firedDose();
    const id = await t.insertFollowUp(t.root.id, plus(t.fired, 15));
    expect((await t.occurrence(id)).dose_occurrence_id).toBe(t.root.dose_occurrence_id);

    await t.pass(plus(t.fired, 2));
    expect((await t.occurrence(id)).state).toBe('PENDING');

    await createDoseRepository(t.db, t.clock(plus(t.fired, 3)), t.ownerId).log({
      doseId: t.root.dose_occurrence_id!,
      status: 'TAKEN',
    });
    await t.pass(plus(t.fired, 5));
    expect((await t.occurrence(id)).state).toBe('CANCELED');
    const logs = await t.db.read((c) =>
      c.all<{ dose_occurrence_id: string }>('SELECT dose_occurrence_id FROM dose_logs'),
    );
    expect(logs).toEqual([{ dose_occurrence_id: t.root.dose_occurrence_id }]);
  });

  it('cancels a follow-up when its vaccine due item is fulfilled', async () => {
    const t = await firedVaccine();
    const id = await t.insertFollowUp(t.root.id, plus(VACCINE_FIRES, 15));

    await t.pass(plus(VACCINE_FIRES, 2));
    expect((await t.occurrence(id)).state).toBe('PENDING');

    await createVaccineRepository(t.db, t.clock(plus(VACCINE_FIRES, 3)), t.ownerId).create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-12-13',
      fulfillsDueItemId: t.v.nextDue!.id,
    });
    await t.pass(plus(VACCINE_FIRES, 5));
    expect((await t.occurrence(id)).state).toBe('CANCELED');
  });

  it('suppresses a follow-up when the pet is archived', async () => {
    const t = await firedCustom();
    const id = await t.insertFollowUp(t.root.id, plus(CUSTOM_FIRES, 15));
    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [plus(CUSTOM_FIRES, 2), t.pet.id]);

    await t.pass(plus(CUSTOM_FIRES, 5));
    expect((await t.occurrence(id)).state).toBe('SUPPRESSED');
  });

  it('suppresses a dose follow-up that fires after the next dose is due', async () => {
    const t = await firedDose();
    const id = await t.insertFollowUp(t.root.id, SECOND_DOSE);

    await t.pass(plus(t.fired, 2));
    expect((await t.occurrence(id)).state).toBe('PENDING');

    await t.pass(plus(SECOND_DOSE, 1));
    expect(await t.occurrence(id)).toMatchObject({ state: 'SUPPRESSED', available_at: null });
  });

  it('keeps a second follow-up in a chain', async () => {
    const t = await firedCustom();
    const first = await t.insertFollowUp(t.root.id, plus(CUSTOM_FIRES, 15));
    await t.pass(plus(CUSTOM_FIRES, 16));
    expect((await t.occurrence(first)).state).toBe('AVAILABLE');

    const second = await t.insertFollowUp(first, plus(CUSTOM_FIRES, 31));
    expect((await t.occurrence(first)).occurrence_key).toBe(`${t.root.occurrence_key}~snooze:1`);
    expect((await t.occurrence(second)).occurrence_key).toBe(`${t.root.occurrence_key}~snooze:2`);

    await t.pass(plus(CUSTOM_FIRES, 20));
    expect((await t.occurrence(second)).state).toBe('PENDING');

    await t.pass(plus(CUSTOM_FIRES, 32));
    expect(await t.occurrence(second)).toMatchObject({
      state: 'AVAILABLE',
      available_at: plus(CUSTOM_FIRES, 32),
    });
  });

  it('never creates or re-creates follow-ups', async () => {
    const t = await firedCustom();
    const id = await t.insertFollowUp(t.root.id, plus(CUSTOM_FIRES, 15));
    await t.setEnabled(false, plus(CUSTOM_FIRES, 2));
    await t.pass(plus(CUSTOM_FIRES, 3));
    expect((await t.occurrence(id)).state).toBe('CANCELED');

    await t.setEnabled(true, plus(CUSTOM_FIRES, 4));
    for (const minutes of [5, 16, 60, 24 * 60]) {
      const result = await t.pass(plus(CUSTOM_FIRES, minutes));
      expect(result.added).toBe(0);
    }
    expect((await t.followUps()).map((o) => [o.id, o.state])).toEqual([[id, 'CANCELED']]);
  });
});

describe('checkSource: snooze follow-ups', () => {
  it("opens a follow-up's source like its root", async () => {
    const custom = await firedCustom();
    const dose = await firedDose();
    const vaccine = await firedVaccine();
    for (const t of [custom, dose, vaccine]) {
      const first = await t.insertFollowUp(t.root.id, '2027-01-01T00:00:00.000Z');
      const root = await t.reminders.checkSource(t.root.id);
      expect(root.available).toBe(true);
      expect(await t.reminders.checkSource(first)).toEqual(root);
    }
    expect(await custom.reminders.checkSource(custom.root.id)).toMatchObject({ kind: 'CUSTOM' });
    expect(await dose.reminders.checkSource(dose.root.id)).toMatchObject({ kind: 'PRESCRIPTION' });
    expect(await vaccine.reminders.checkSource(vaccine.root.id)).toMatchObject({
      kind: 'VACCINE',
    });
  });

  it('runs inside an open write, for `inbox.open`', async () => {
    const t = await firedCustom();
    const first = await t.insertFollowUp(t.root.id, plus(CUSTOM_FIRES, 15));
    const inWrite = await t.db.write(['reminder_occurrences'], (c) =>
      checkSourceIn(c, t.ownerId, first),
    );
    expect(inWrite).toEqual(await t.reminders.checkSource(t.root.id));
  });
});

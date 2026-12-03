import { describe, expect, it } from 'vitest';
import { addOtherOwnerPet, openReadyTestData, openTestData } from '../testing/test-data';
import { isDelayed } from './reconcile';
import { createRemindersRepository } from './reminders-repository';
import type { SourceAdapter } from './source';

const START = new Date('2026-12-03T00:00:00Z');
const ZEROS = { added: 0, canceled: 0, suppressed: 0, available: 0 };

interface OccurrenceRow {
  id: string;
  owner_id: string;
  schedule_id: string;
  schedule_version: number;
  occurrence_key: string;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
}

interface ScheduleRow {
  id: string;
  owner_id: string;
  care_record_id: string;
  care_record_kind: string;
  schedule_version: number;
  suppressed_by_archive: number;
}

async function setup(now = START) {
  const data = await openReadyTestData({ now });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const vaccine = (nextDueOn?: string, vaccineName = 'Rabies') =>
    data.vaccines.create({ petId: pet.id, vaccineName, administeredOn: '2026-11-20', nextDueOn });
  /** The repository with the clock moved to `iso`. */
  const at = (iso: string, adapters?: readonly SourceAdapter[]) =>
    createRemindersRepository(
      data.db,
      { ...data.deps, now: () => new Date(iso) },
      data.ownerId,
      adapters,
    );
  const occurrences = () =>
    data.db.read((c) =>
      c.all<OccurrenceRow>(
        'SELECT * FROM reminder_occurrences ORDER BY schedule_version, occurrence_key',
      ),
    );
  const schedules = () =>
    data.db.read((c) => c.all<ScheduleRow>('SELECT * FROM reminder_schedules ORDER BY id'));
  const sql = (query: string, params: (string | number)[] = []) =>
    data.db.write(['pets', 'care_records', 'vaccine_due_items', 'notification_handoffs'], (c) =>
      c.run(query, params),
    );
  return { ...data, pet, vaccine, at, occurrences, schedules, sql };
}

describe('reconcile: criterion 1, a due date gets a reminder', () => {
  it('creates one schedule and one pending occurrence at the planned trigger', async () => {
    const { vaccine, reminders, occurrences, schedules, ownerId } = await setup();
    const v = await vaccine('2026-12-20');

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1 });

    const [schedule, ...more] = await schedules();
    expect(more).toEqual([]);
    expect(schedule).toMatchObject({
      owner_id: ownerId,
      care_record_id: v.id,
      care_record_kind: 'VACCINE',
      schedule_version: 1,
      suppressed_by_archive: 0,
    });
    expect(await occurrences()).toEqual([
      expect.objectContaining({
        owner_id: ownerId,
        schedule_id: schedule!.id,
        schedule_version: 1,
        occurrence_key: `vaccine-due:${v.nextDue!.id}:2026-12-20`,
        trigger_at_utc: '2026-12-13T01:00:00.000Z',
        state: 'PENDING',
        available_at: null,
      }),
    ]);
  });

  it('adds nothing on a second pass', async () => {
    const { vaccine, reminders, occurrences } = await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();
    expect(await reminders.reconcile()).toEqual(ZEROS);
    expect(await occurrences()).toHaveLength(1);
  });

  it('makes the occurrence available at its trigger', async () => {
    const { vaccine, reminders, occurrences, at } = await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();

    expect(await at('2026-12-13T01:00:00.000Z').reconcile()).toEqual({ ...ZEROS, available: 1 });
    const [occurrence] = await occurrences();
    expect(occurrence).toMatchObject({
      state: 'AVAILABLE',
      available_at: '2026-12-13T01:00:00.000Z',
    });
    expect(isDelayed(occurrence!.trigger_at_utc, occurrence!.available_at!)).toBe(false);
  });
});

describe('reconcile: criterion 2, reminders follow their source', () => {
  it('cancels the reminder of a fulfilled due date', async () => {
    const { vaccine, reminders, occurrences, sql } = await setup();
    const a = await vaccine('2026-12-20');
    const b = await vaccine(undefined, 'Booster');
    await reminders.reconcile();
    await sql('UPDATE vaccine_due_items SET fulfilled_by_vaccination_id = ? WHERE id = ?', [
      b.id,
      a.nextDue!.id,
    ]);

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, canceled: 1 });
    expect((await occurrences()).map((o) => o.state)).toEqual(['CANCELED']);
  });

  it('cancels the reminder of a voided record', async () => {
    const { vaccine, reminders, occurrences, sql } = await setup();
    const v = await vaccine('2026-12-20');
    await reminders.reconcile();
    await sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Typo', voided_at = ? WHERE id = ?`,
      ['2026-12-03T00:00:00.000Z', v.id],
    );

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, canceled: 1 });
    expect((await occurrences()).map((o) => o.state)).toEqual(['CANCELED']);
  });

  it('replaces the reminder when the due date changes', async () => {
    const { vaccine, reminders, occurrences, sql } = await setup();
    const v = await vaccine('2026-12-20');
    await reminders.reconcile();
    await sql('UPDATE vaccine_due_items SET due_on = ? WHERE id = ?', [
      '2026-12-27',
      v.nextDue!.id,
    ]);

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1, canceled: 1 });
    expect((await occurrences()).map((o) => [o.occurrence_key, o.state, o.trigger_at_utc])).toEqual(
      [
        [`vaccine-due:${v.nextDue!.id}:2026-12-20`, 'CANCELED', '2026-12-13T01:00:00.000Z'],
        [`vaccine-due:${v.nextDue!.id}:2026-12-27`, 'PENDING', '2026-12-20T01:00:00.000Z'],
      ],
    );
  });

  it('brings a canceled key back in a new version when the due date changes back', async () => {
    const { vaccine, reminders, occurrences, schedules, sql } = await setup();
    const v = await vaccine('2026-12-20');
    await reminders.reconcile();
    await sql('UPDATE vaccine_due_items SET due_on = ? WHERE id = ?', [
      '2026-12-27',
      v.nextDue!.id,
    ]);
    await reminders.reconcile();
    await sql('UPDATE vaccine_due_items SET due_on = ? WHERE id = ?', [
      '2026-12-20',
      v.nextDue!.id,
    ]);

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1, canceled: 1 });
    expect((await schedules())[0]!.schedule_version).toBe(2);
    expect((await occurrences()).filter((o) => o.state === 'PENDING')).toEqual([
      expect.objectContaining({
        schedule_version: 2,
        occurrence_key: `vaccine-due:${v.nextDue!.id}:2026-12-20`,
        trigger_at_utc: '2026-12-13T01:00:00.000Z',
      }),
    ]);
  });

  it('suppresses the reminders of an archived pet, and restoring the pet adds nothing', async () => {
    const { vaccine, reminders, occurrences, schedules, sql, pet } = await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-12-03T00:00:00.000Z', pet.id]);

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, suppressed: 1 });
    expect((await occurrences()).map((o) => o.state)).toEqual(['SUPPRESSED']);
    expect((await schedules())[0]!.suppressed_by_archive).toBe(1);

    await sql('UPDATE pets SET archived_at = NULL WHERE id = ?', [pet.id]);
    expect(await reminders.reconcile()).toEqual(ZEROS);
    expect((await occurrences()).map((o) => o.state)).toEqual(['SUPPRESSED']);
  });

  it('moves the reminder to a new schedule version when the lead time changes', async () => {
    const { vaccine, reminders, occurrences, schedules, reminderPreferences } = await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();
    await reminderPreferences.update({ version: 1, vaccineLeadDays: 1 });

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1, canceled: 1 });
    expect((await schedules())[0]!.schedule_version).toBe(2);
    expect(
      (await occurrences()).map((o) => [o.schedule_version, o.state, o.trigger_at_utc]),
    ).toEqual([
      [1, 'CANCELED', '2026-12-13T01:00:00.000Z'],
      [2, 'PENDING', '2026-12-19T01:00:00.000Z'],
    ]);
  });

  it('never re-reminds after the occurrence is available, even if the lead time changes', async () => {
    const { vaccine, reminders, occurrences, at, reminderPreferences } = await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();
    await at('2026-12-13T01:00:00.000Z').reconcile();
    await reminderPreferences.update({ version: 1, vaccineLeadDays: 1 });

    expect(await at('2026-12-13T02:00:00.000Z').reconcile()).toEqual(ZEROS);
    expect((await occurrences()).map((o) => o.state)).toEqual(['AVAILABLE']);
  });

  it('delivers a passed trigger instead of moving it when the timing changes', async () => {
    const { vaccine, reminders, occurrences, schedules, at, sql, ownerId, reminderPreferences } =
      await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();
    const [shown] = await occurrences();
    await sql(
      'INSERT INTO notification_handoffs (occurrence_id, owner_id, handed_at) VALUES (?, ?, ?)',
      [shown!.id, ownerId, '2026-12-12T00:00:00.000Z'],
    );
    await reminderPreferences.update({ version: 1, vaccineLeadDays: 1 });

    expect(await at('2026-12-13T02:00:00.000Z').reconcile()).toEqual({ ...ZEROS, available: 1 });
    expect((await schedules())[0]!.schedule_version).toBe(1);
    expect(await occurrences()).toEqual([
      expect.objectContaining({ id: shown!.id, state: 'AVAILABLE' }),
    ]);
  });

  it('replaces the reminder in the new zone when the owner changes zone', async () => {
    const { vaccine, reminders, occurrences, owner } = await setup();
    await vaccine('2026-12-20');
    await reminders.reconcile();
    const { version } = await owner.get();
    await owner.update({ version, timeZone: 'Europe/London' });

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1, canceled: 1 });
    expect(
      (await occurrences()).map((o) => [o.schedule_version, o.state, o.trigger_at_utc]),
    ).toEqual([
      [1, 'CANCELED', '2026-12-13T01:00:00.000Z'],
      [2, 'PENDING', '2026-12-13T09:00:00.000Z'],
    ]);
  });
});

describe('reconcile: late reminders', () => {
  it('keeps a late adjustment that is still ahead', async () => {
    const { vaccine, reminders, occurrences, at } = await setup();
    await vaccine('2026-12-06');
    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1 });
    expect(await occurrences()).toEqual([
      expect.objectContaining({
        schedule_version: 1,
        state: 'PENDING',
        trigger_at_utc: '2026-12-03T01:00:00.000Z',
      }),
    ]);

    expect(await at('2026-12-03T00:30:00.000Z').reconcile()).toEqual(ZEROS);
    expect(await occurrences()).toEqual([
      expect.objectContaining({
        schedule_version: 1,
        state: 'PENDING',
        trigger_at_utc: '2026-12-03T01:00:00.000Z',
      }),
    ]);
  });

  it('moves an on-time reminder to the next delivery when a new lead puts its time in the past', async () => {
    const { vaccine, reminders, occurrences, at, reminderPreferences } = await setup();
    await reminderPreferences.update({ version: 1, vaccineLeadDays: 1 });
    await vaccine('2026-12-20');
    await reminders.reconcile(); // on time: 2026-12-19T01:00Z
    // Lead 7 puts the planned time at 2026-12-13T01:00Z, already passed on 12-14.
    await reminderPreferences.update({ version: 2, vaccineLeadDays: 7 });

    expect(await at('2026-12-14T00:00:00.000Z').reconcile()).toEqual({
      ...ZEROS,
      added: 1,
      canceled: 1,
    });
    expect(
      (await occurrences()).map((o) => [o.schedule_version, o.state, o.trigger_at_utc]),
    ).toEqual([
      [1, 'CANCELED', '2026-12-19T01:00:00.000Z'],
      [2, 'PENDING', '2026-12-14T01:00:00.000Z'],
    ]);
  });

  it('cancels a future reminder once its source is overdue, and adds nothing for it', async () => {
    const { vaccine, at, occurrences, schedules } = await setup();
    const v = await vaccine();
    let late = false;
    const fake: SourceAdapter = {
      kind: 'VACCINE',
      desired: async () => [
        {
          careRecordId: v.id,
          kind: 'VACCINE',
          occurrenceKey: 'due:a',
          plannedTrigger: late ? '2026-12-02T01:00:00.000Z' : '2026-12-13T01:00:00.000Z',
          lateTrigger: null,
        },
      ],
    };
    const now = START.toISOString();
    await at(now, [fake]).reconcile();
    late = true;

    expect(await at(now, [fake]).reconcile()).toEqual({ ...ZEROS, canceled: 1 });
    expect((await schedules())[0]!.schedule_version).toBe(2);
    expect((await occurrences()).map((o) => [o.schedule_version, o.state])).toEqual([
      [1, 'CANCELED'],
    ]);
  });
});

describe('reconcile: many keys on one schedule', () => {
  it('moves every pending key to the new version when one key changes', async () => {
    const { vaccine, at, occurrences, schedules } = await setup();
    const v = await vaccine();
    let second = '2026-12-14T01:00:00.000Z';
    const fake: SourceAdapter = {
      kind: 'VACCINE',
      desired: async () => [
        {
          careRecordId: v.id,
          kind: 'VACCINE',
          occurrenceKey: 'dose:a',
          plannedTrigger: '2026-12-13T01:00:00.000Z',
          lateTrigger: null,
        },
        {
          careRecordId: v.id,
          kind: 'VACCINE',
          occurrenceKey: 'dose:b',
          plannedTrigger: second,
          lateTrigger: null,
        },
      ],
    };
    const now = START.toISOString();
    expect(await at(now, [fake]).reconcile()).toEqual({ ...ZEROS, added: 2 });

    second = '2026-12-15T01:00:00.000Z';
    expect(await at(now, [fake]).reconcile()).toEqual({ ...ZEROS, added: 2, canceled: 2 });

    expect((await schedules())[0]!.schedule_version).toBe(2);
    const pending = (await occurrences()).filter((o) => o.state === 'PENDING');
    expect(pending.map((o) => [o.schedule_version, o.occurrence_key, o.trigger_at_utc])).toEqual([
      [2, 'dose:a', '2026-12-13T01:00:00.000Z'],
      [2, 'dose:b', '2026-12-15T01:00:00.000Z'],
    ]);
  });
});

describe('reconcile: triggers that passed while the app was closed', () => {
  async function pending() {
    const data = await setup();
    await data.vaccine('2026-12-20');
    await data.reminders.reconcile(); // trigger 2026-12-13T01:00Z
    return data;
  }

  it('makes a trigger 2 hours late available, labelled delayed', async () => {
    const { at, occurrences } = await pending();
    expect(await at('2026-12-13T03:00:00.000Z').reconcile()).toEqual({ ...ZEROS, available: 1 });
    const [o] = await occurrences();
    expect(o).toMatchObject({ state: 'AVAILABLE', available_at: '2026-12-13T03:00:00.000Z' });
    expect(isDelayed(o!.trigger_at_utc, o!.available_at!)).toBe(true);
  });

  it('makes a trigger exactly 24 hours late available', async () => {
    const { at, occurrences } = await pending();
    expect(await at('2026-12-14T01:00:00.000Z').reconcile()).toEqual({ ...ZEROS, available: 1 });
    expect((await occurrences())[0]).toMatchObject({
      state: 'AVAILABLE',
      available_at: '2026-12-14T01:00:00.000Z',
    });
  });

  it('suppresses a trigger more than 24 hours late, for good', async () => {
    const { at, occurrences } = await pending();
    expect(await at('2026-12-14T01:01:00.000Z').reconcile()).toEqual({ ...ZEROS, suppressed: 1 });
    expect(await occurrences()).toEqual([
      expect.objectContaining({ state: 'SUPPRESSED', available_at: null }),
    ]);
    expect(await at('2026-12-14T02:00:00.000Z').reconcile()).toEqual(ZEROS);
    expect(await occurrences()).toHaveLength(1);
  });

  it('puts a trigger the OS showed in the inbox on time and drops its handoff', async () => {
    const { at, occurrences, sql, ownerId, db } = await pending();
    const [o] = await occurrences();
    await sql(
      'INSERT INTO notification_handoffs (occurrence_id, owner_id, handed_at) VALUES (?, ?, ?)',
      [o!.id, ownerId, '2026-12-12T00:00:00.000Z'],
    );

    expect(await at('2026-12-13T05:00:00.000Z').reconcile()).toEqual({ ...ZEROS, available: 1 });
    const [after] = await occurrences();
    expect(after).toMatchObject({ state: 'AVAILABLE', available_at: '2026-12-13T01:00:00.000Z' });
    expect(isDelayed(after!.trigger_at_utc, after!.available_at!)).toBe(false);
    expect(await db.read((c) => c.all('SELECT * FROM notification_handoffs'))).toEqual([]);
  });
});

describe('isDelayed', () => {
  it('is false up to 15 minutes late and true after', () => {
    expect(isDelayed('2026-12-13T01:00:00.000Z', '2026-12-13T01:15:00.000Z')).toBe(false);
    expect(isDelayed('2026-12-13T01:00:00.000Z', '2026-12-13T01:15:00.001Z')).toBe(true);
  });
});

describe('reconcile: scope', () => {
  it('does nothing before the owner has set up a profile', async () => {
    const { db, deps, ownerId } = await openTestData({ now: START });
    const at = '2026-12-01T00:00:00.000Z';
    const petId = '01900000-0000-7000-8000-0000000000d1';
    const recordId = '01900000-0000-7000-8000-0000000000d2';
    await db.write(['pets', 'care_records', 'vaccinations', 'vaccine_due_items'], async (c) => {
      await c.run(
        `INSERT INTO pets (id, owner_id, name, species, created_at, updated_at)
         VALUES (?, ?, 'Mochi', 'CAT', ?, ?)`,
        [petId, ownerId, at, at],
      );
      await c.run(
        `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
         VALUES (?, ?, ?, 'VACCINE', '2026-11-20', ?, ?)`,
        [recordId, ownerId, petId, at, at],
      );
      await c.run(
        `INSERT INTO vaccinations (record_id, owner_id, pet_id, vaccine_name, administered_on)
         VALUES (?, ?, ?, 'Rabies', '2026-11-20')`,
        [recordId, ownerId, petId],
      );
      await c.run(
        `INSERT INTO vaccine_due_items (id, owner_id, pet_id, vaccination_id, due_on, created_at, updated_at)
         VALUES ('01900000-0000-7000-8000-0000000000d3', ?, ?, ?, '2026-12-20', ?, ?)`,
        [ownerId, petId, recordId, at, at],
      );
    });

    const reminders = createRemindersRepository(db, deps, ownerId);
    expect(await reminders.reconcile()).toEqual(ZEROS);
    const counts = await db.read((c) =>
      c.get<{ schedules: number; occurrences: number }>(
        `SELECT (SELECT count(*) FROM reminder_schedules) AS schedules,
                (SELECT count(*) FROM reminder_occurrences) AS occurrences`,
      ),
    );
    expect(counts).toEqual({ schedules: 0, occurrences: 0 });
  });

  it("never schedules another owner's due dates and writes no change_log rows", async () => {
    const { db, vaccine, reminders, schedules, occurrences, ownerId } = await setup();
    const other = await addOtherOwnerPet(db);
    const id = '01900000-0000-7000-8000-0000000000c1';
    const at = '2026-12-03T00:00:00.000Z';
    await db.write(['care_records', 'vaccinations', 'vaccine_due_items'], async (c) => {
      await c.run(
        `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
         VALUES (?, ?, ?, 'VACCINE', '2026-11-20', ?, ?)`,
        [id, other.ownerId, other.petId, at, at],
      );
      await c.run(
        `INSERT INTO vaccinations (record_id, owner_id, pet_id, vaccine_name, administered_on)
         VALUES (?, ?, ?, 'Rabies', '2026-11-20')`,
        [id, other.ownerId, other.petId],
      );
      await c.run(
        `INSERT INTO vaccine_due_items (id, owner_id, pet_id, vaccination_id, due_on, created_at, updated_at)
         VALUES ('01900000-0000-7000-8000-0000000000c2', ?, ?, ?, '2026-12-20', ?, ?)`,
        [other.ownerId, other.petId, id, at, at],
      );
    });
    const mine = await vaccine('2026-12-21');
    const changes = () =>
      db.read((c) => c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'));
    const before = await changes();

    expect(await reminders.reconcile()).toEqual({ ...ZEROS, added: 1 });
    expect((await schedules()).map((s) => [s.owner_id, s.care_record_id])).toEqual([
      [ownerId, mine.id],
    ]);
    expect((await occurrences()).map((o) => o.owner_id)).toEqual([ownerId]);
    expect(await changes()).toEqual(before);
  });

  it('shifts a delivery time that daylight saving skips', async () => {
    const data = await openReadyTestData({ now: new Date('2026-03-01T00:00:00Z') });
    const { version } = await data.owner.get();
    await data.owner.update({ version, timeZone: 'Europe/Malta' });
    await data.reminderPreferences.update({ version: 1, dateOnlyDeliveryTime: '02:30' });
    const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
    await data.vaccines.create({
      petId: pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-02-20',
      nextDueOn: '2026-04-05',
    });

    expect(await data.reminders.reconcile()).toEqual({ ...ZEROS, added: 1 });
    const rows = await data.db.read((c) =>
      c.all<OccurrenceRow>('SELECT * FROM reminder_occurrences'),
    );
    expect(rows.map((o) => o.trigger_at_utc)).toEqual(['2026-03-29T01:00:00.000Z']);
  });
});

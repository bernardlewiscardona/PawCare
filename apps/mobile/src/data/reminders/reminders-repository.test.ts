import { describe, expect, it } from 'vitest';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { createRemindersRepository } from './reminders-repository';

const START = new Date('2026-12-03T00:00:00Z');

async function setup() {
  const data = await openReadyTestData({ now: START });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const vaccine = (nextDueOn: string, vaccineName = 'Rabies') =>
    data.vaccines.create({ petId: pet.id, vaccineName, administeredOn: '2026-11-20', nextDueOn });
  const sql = (query: string, params: (string | number)[] = []) =>
    data.db.write(
      [
        'pets',
        'care_records',
        'vaccine_due_items',
        'reminder_occurrences',
        'notification_handoffs',
      ],
      (c) => c.run(query, params),
    );
  const occurrenceFor = (recordId: string) =>
    data.db.read((c) =>
      c.get<{ id: string }>(
        `SELECT o.id AS id FROM reminder_occurrences o
           JOIN reminder_schedules s ON s.id = o.schedule_id
          WHERE s.care_record_id = ?`,
        [recordId],
      ),
    );
  const handoffs = () =>
    data.db.read((c) =>
      c.all<{ occurrence_id: string }>('SELECT occurrence_id FROM notification_handoffs'),
    );
  const setState = (id: string, state: string) =>
    sql(
      "UPDATE reminder_occurrences SET state = ?, available_at = CASE WHEN ? = 'AVAILABLE' THEN '2026-12-03T00:00:00.000Z' END WHERE id = ?",
      [state, state, id],
    );
  return { ...data, pet, vaccine, sql, occurrenceFor, handoffs, setState };
}

describe('upcoming', () => {
  it('lists the earliest future pending occurrences in order and skips the rest', async () => {
    const t = await setup();
    const a = await t.vaccine('2026-12-30', 'A');
    const b = await t.vaccine('2026-12-20', 'B');
    const c = await t.vaccine('2027-01-20', 'C');
    const avail = await t.vaccine('2026-12-25', 'D');
    const canceled = await t.vaccine('2026-12-26', 'E');
    await t.reminders.reconcile();
    await t.setState((await t.occurrenceFor(avail.id))!.id, 'AVAILABLE');
    await t.setState((await t.occurrenceFor(canceled.id))!.id, 'CANCELED');
    const bId = (await t.occurrenceFor(b.id))!.id;
    const aId = (await t.occurrenceFor(a.id))!.id;
    const cId = (await t.occurrenceFor(c.id))!.id;

    const two = await t.reminders.upcoming(2);
    expect(two.map((o) => o.occurrenceId)).toEqual([bId, aId]);
    expect(two[0]).toEqual({ occurrenceId: bId, triggerAt: '2026-12-13T01:00:00.000Z' });

    const all = await t.reminders.upcoming(100);
    expect(all.map((o) => o.occurrenceId)).toEqual([bId, aId, cId]);
    expect(await t.reminders.upcoming(0)).toHaveLength(1);
  });

  it('excludes occurrences whose trigger has passed', async () => {
    const t = await setup();
    const v = await t.vaccine('2026-12-20');
    await t.reminders.reconcile();
    const later = createRemindersRepository(
      t.db,
      { ...t.deps, now: () => new Date('2026-12-14T00:00:00Z') },
      t.ownerId,
    );
    expect(await later.upcoming(10)).toEqual([]);
    expect(await t.occurrenceFor(v.id)).toBeTruthy();
  });
});

describe('dueOrDelivered', () => {
  it('returns this owner ids that are available or pending past their trigger', async () => {
    const t = await setup();
    const past = await t.vaccine('2026-12-05', 'Past');
    const avail = await t.vaccine('2026-12-25', 'Avail');
    const future = await t.vaccine('2026-12-30', 'Future');
    const canceled = await t.vaccine('2026-12-26', 'Canceled');
    const suppressed = await t.vaccine('2026-12-27', 'Suppressed');
    await t.reminders.reconcile();
    const id = async (r: { id: string }) => (await t.occurrenceFor(r.id))!.id;
    const [pastId, availId, futureId, canceledId, suppressedId] = [
      await id(past),
      await id(avail),
      await id(future),
      await id(canceled),
      await id(suppressed),
    ];
    await t.setState(availId, 'AVAILABLE');
    await t.setState(canceledId, 'CANCELED');
    await t.setState(suppressedId, 'SUPPRESSED');
    const later = createRemindersRepository(
      t.db,
      { ...t.deps, now: () => new Date('2026-12-14T00:00:00Z') },
      t.ownerId,
    );
    const all = [pastId, availId, futureId, canceledId, suppressedId, 'unknown'];
    expect((await later.dueOrDelivered(all)).sort()).toEqual([pastId, availId].sort());
    expect(await later.dueOrDelivered([])).toEqual([]);

    const other = await addOtherOwnerPet(t.db);
    const otherRepo = createRemindersRepository(t.db, t.deps, other.ownerId);
    expect(await otherRepo.dueOrDelivered(all)).toEqual([]);
  });
});

describe('handoffs', () => {
  it('writes a handoff once and leaves watchers alone on repeats', async () => {
    const t = await setup();
    const v = await t.vaccine('2026-12-20');
    await t.reminders.reconcile();
    const id = (await t.occurrenceFor(v.id))!.id;
    await t.reminders.recordHandoffs([id]);
    const first = await t.db.read((c) =>
      c.get<{ handed_at: string }>('SELECT handed_at FROM notification_handoffs'),
    );
    const seen: string[][] = [];
    t.db.subscribe((tables) => seen.push([...tables]));
    const later = createRemindersRepository(
      t.db,
      { ...t.deps, now: () => new Date('2026-12-04T00:00:00Z') },
      t.ownerId,
    );
    await later.recordHandoffs([id]);
    const again = await t.db.read((c) =>
      c.get<{ handed_at: string }>('SELECT handed_at FROM notification_handoffs'),
    );
    expect(again).toEqual(first);
    expect(seen.flat()).not.toContain('reminder_occurrences');
  });

  it('stores only this owner pending ids and clears them', async () => {
    const t = await setup();
    const p = await t.vaccine('2026-12-20', 'P');
    const a = await t.vaccine('2026-12-25', 'A');
    await t.reminders.reconcile();
    const pending = (await t.occurrenceFor(p.id))!.id;
    const available = (await t.occurrenceFor(a.id))!.id;
    await t.setState(available, 'AVAILABLE');
    const other = await addOtherOwnerPet(t.db);
    const otherRepo = createRemindersRepository(t.db, t.deps, other.ownerId);

    await otherRepo.recordHandoffs([pending]);
    expect(await t.handoffs()).toEqual([]);

    await t.reminders.recordHandoffs([pending, available, 'unknown']);
    await t.reminders.recordHandoffs([pending]);
    expect(await t.handoffs()).toEqual([{ occurrence_id: pending }]);

    await t.reminders.clearHandoffs([pending, 'unknown']);
    expect(await t.handoffs()).toEqual([]);
    await t.reminders.recordHandoffs([]);
    await t.reminders.clearHandoffs([]);
  });
});

describe('checkSource', () => {
  async function eligible() {
    const t = await setup();
    const v = await t.vaccine('2026-12-20');
    await t.reminders.reconcile();
    const id = (await t.occurrenceFor(v.id))!.id;
    return { ...t, v, id };
  }
  const NO = { available: false };

  it('is available for a pending or available reminder', async () => {
    const t = await eligible();
    const yes = { available: true, kind: 'VACCINE', petId: t.pet.id, recordId: t.v.id };
    expect(await t.reminders.checkSource(t.id)).toEqual(yes);
    await t.setState(t.id, 'AVAILABLE');
    expect(await t.reminders.checkSource(t.id)).toEqual(yes);
  });

  it('stays available for a delivered occurrence of an older schedule version', async () => {
    const t = await eligible();
    await t.setState(t.id, 'AVAILABLE');
    await t.sql('UPDATE reminder_schedules SET schedule_version = 2 WHERE care_record_id = ?', [
      t.v.id,
    ]);
    expect(await t.reminders.checkSource(t.id)).toEqual({
      available: true,
      kind: 'VACCINE',
      petId: t.pet.id,
      recordId: t.v.id,
    });
  });

  it('is unavailable once fulfilled', async () => {
    const t = await eligible();
    const next = await t.vaccine('2027-06-01', 'Other');
    await t.sql(
      'UPDATE vaccine_due_items SET fulfilled_by_vaccination_id = ? WHERE vaccination_id = ?',
      [next.id, t.v.id],
    );
    expect(await t.reminders.checkSource(t.id)).toEqual(NO);
  });

  it('is unavailable when voided', async () => {
    const t = await eligible();
    await t.sql(
      "UPDATE care_records SET status = 'VOIDED', void_reason = 'Entered by mistake', voided_at = '2026-12-03T00:00:00.000Z' WHERE id = ?",
      [t.v.id],
    );
    expect(await t.reminders.checkSource(t.id)).toEqual(NO);
  });

  it('is unavailable when the pet is archived', async () => {
    const t = await eligible();
    await t.sql("UPDATE pets SET archived_at = '2026-12-03T00:00:00.000Z' WHERE id = ?", [
      t.pet.id,
    ]);
    expect(await t.reminders.checkSource(t.id)).toEqual(NO);
  });

  it('is unavailable when the due date changed', async () => {
    const t = await eligible();
    await t.sql("UPDATE vaccine_due_items SET due_on = '2026-12-28' WHERE vaccination_id = ?", [
      t.v.id,
    ]);
    expect(await t.reminders.checkSource(t.id)).toEqual(NO);
  });

  it('is unavailable for canceled and suppressed occurrences', async () => {
    const t = await eligible();
    await t.setState(t.id, 'CANCELED');
    expect(await t.reminders.checkSource(t.id)).toEqual(NO);
    await t.setState(t.id, 'SUPPRESSED');
    expect(await t.reminders.checkSource(t.id)).toEqual(NO);
  });

  it('is unavailable for unknown, malformed and other owner ids', async () => {
    const t = await eligible();
    expect(await t.reminders.checkSource('01900000-0000-7000-8000-0000000000ff')).toEqual(NO);
    expect(await t.reminders.checkSource('nope')).toEqual(NO);
    const other = await addOtherOwnerPet(t.db);
    const otherRepo = createRemindersRepository(t.db, t.deps, other.ownerId);
    expect(await otherRepo.checkSource(t.id)).toEqual(NO);
  });
});

import { describe, expect, it } from 'vitest';
import { createDoseRepository } from '../doses/dose-repository';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput } from '../types';
import { createRemindersRepository } from './reminders-repository';

// 10:00 in Manila, the owner's zone. Doses at 08:00 and 20:00 Manila = 00:00Z and 12:00Z.
const START = new Date('2026-12-03T02:00:00Z');
const FIRST = '2026-12-03T12:00:00.000Z';
const SECOND = '2026-12-04T00:00:00.000Z';

interface ReminderRow {
  id: string;
  occurrence_key: string;
  dose_occurrence_id: string | null;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
  kind: string;
}

async function setup() {
  const data = await openReadyTestData({ now: START });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const rx = (over: Partial<CreatePrescriptionInput> = {}) =>
    data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-03',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      ...over,
    });
  const repo = (iso: string) =>
    createRemindersRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId);
  const pass = (iso: string) => repo(iso).reconcile();
  const reminders = () =>
    data.db.read((c) =>
      c.all<ReminderRow>(
        `SELECT o.id, o.occurrence_key, o.dose_occurrence_id, o.trigger_at_utc, o.state,
                o.available_at, s.care_record_kind AS kind
           FROM reminder_occurrences o
           JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
          ORDER BY o.trigger_at_utc, o.id`,
      ),
    );
  const doses = () =>
    data.db.read((c) =>
      c.all<{ id: string; scheduled_at_utc: string; schedule_version: number }>(
        `SELECT id, scheduled_at_utc, schedule_version FROM dose_occurrences
          WHERE invalidated_at IS NULL ORDER BY scheduled_at_utc`,
      ),
    );
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(
      [
        'pets',
        'care_records',
        'prescriptions',
        'prescription_times',
        'dose_occurrences',
        'reminder_occurrences',
        'notification_handoffs',
      ],
      (c) => c.run(query, params),
    );
  const handOff = (id: string) =>
    sql('INSERT INTO notification_handoffs (occurrence_id, owner_id, handed_at) VALUES (?, ?, ?)', [
      id,
      data.ownerId,
      START.toISOString(),
    ]);
  const byState = async (state: string) =>
    (await reminders()).filter((r) => r.kind === 'PRESCRIPTION' && r.state === state);
  // Logs a dose as the owner would at `iso` (a dose can be logged on or before its local day).
  const logAt = (iso: string, doseId: string, status: 'TAKEN' | 'SKIPPED' = 'TAKEN') =>
    createDoseRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId).log({
      doseId,
      status,
    });
  const logRows = () =>
    data.db.read((c) =>
      c.all<Record<string, unknown>>('SELECT * FROM dose_logs ORDER BY dose_occurrence_id'),
    );
  return { ...data, logAt, logRows, pet, rx, repo, pass, reminders, doses, sql, handOff, byState };
}

describe('prescription source: one reminder per dose', () => {
  it('creates a pending reminder for each future dose, linked to it', async () => {
    const { rx, pass, reminders, doses } = await setup();
    await rx();
    await pass(START.toISOString());
    const rows = await reminders();
    const ds = await doses();
    expect(rows).toHaveLength(28);
    expect(rows.every((r) => r.kind === 'PRESCRIPTION' && r.state === 'PENDING')).toBe(true);
    expect(rows.map((r) => r.dose_occurrence_id)).toEqual(ds.map((d) => d.id));
    expect(rows.map((r) => r.occurrence_key)).toEqual(ds.map((d) => `dose:${d.id}`));
    expect(rows.map((r) => r.trigger_at_utc)).toEqual(ds.map((d) => d.scheduled_at_utc));
    // Created at 10:00: today's 08:00 dose never existed, so it has no reminder.
    expect(rows[0]!.trigger_at_utc).toBe(FIRST);
  });

  it('delivers a handed-off dose on time, once', async () => {
    const { rx, pass, reminders, handOff } = await setup();
    await rx();
    await pass(START.toISOString());
    const first = (await reminders())[0]!;
    await handOff(first.id);
    await pass('2026-12-03T12:01:00.000Z');
    await pass('2026-12-03T12:02:00.000Z');
    const rows = await reminders();
    // The later passes also move the 14-day window on by one dose; no key appears twice.
    expect(new Set(rows.map((r) => r.occurrence_key)).size).toBe(rows.length);
    expect(rows.filter((r) => r.dose_occurrence_id === first.dose_occurrence_id)).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, state: 'AVAILABLE', available_at: FIRST });
  });

  it('shows a late dose as delayed, and drops it once the next dose is due', async () => {
    const late = await setup();
    await late.rx();
    await late.pass(START.toISOString());
    await late.pass('2026-12-03T14:00:00.000Z');
    expect((await late.reminders())[0]).toMatchObject({
      state: 'AVAILABLE',
      available_at: '2026-12-03T14:00:00.000Z',
    });

    const missed = await setup();
    await missed.rx();
    await missed.pass(START.toISOString());
    await missed.pass(SECOND);
    const [first, second] = await missed.reminders();
    expect(first).toMatchObject({ trigger_at_utc: FIRST, state: 'SUPPRESSED' });
    expect(second).toMatchObject({
      trigger_at_utc: SECOND,
      state: 'AVAILABLE',
      available_at: SECOND,
    });
  });

  it('after 20 days with the app closed, shows none of the old dose reminders', async () => {
    for (const handedOff of [false, true]) {
      const s = await setup();
      await s.rx();
      await s.pass(START.toISOString());
      if (handedOff) for (const r of await s.reminders()) await s.handOff(r.id);
      await s.pass('2026-12-23T02:00:00.000Z');
      expect(await s.byState('AVAILABLE')).toEqual([]);
      // Older than 14 days: cancelled by step 4 (the spec allows it); newer: suppressed.
      const old = (await s.reminders()).filter(
        (r) => r.trigger_at_utc < '2026-12-23T02:00:00.000Z',
      );
      expect(old).toHaveLength(28);
      expect(old.every((r) => r.state === 'SUPPRESSED' || r.state === 'CANCELED')).toBe(true);
    }
  });

  it('keeps the 24-hour rule for the last dose of a course', async () => {
    const dropped = await setup();
    await dropped.rx({ endsOn: '2026-12-03' });
    await dropped.pass(START.toISOString());
    await dropped.pass('2026-12-04T18:00:00.000Z');
    expect(await dropped.reminders()).toEqual([
      expect.objectContaining({ trigger_at_utc: FIRST, state: 'SUPPRESSED' }),
    ]);

    const shown = await setup();
    await shown.rx({ endsOn: '2026-12-03' });
    await shown.pass(START.toISOString());
    await shown.pass('2026-12-03T14:00:00.000Z');
    expect(await shown.reminders()).toEqual([
      expect.objectContaining({ trigger_at_utc: FIRST, state: 'AVAILABLE' }),
    ]);
  });

  it('moves pending reminders to the new doses after a zone change', async () => {
    const { rx, pass, owner, byState, doses } = await setup();
    await rx();
    await pass(START.toISOString());
    await owner.update({ version: (await owner.get()).version, timeZone: 'America/Los_Angeles' });
    await pass('2026-12-04T02:00:00.000Z');
    expect(await byState('CANCELED')).toHaveLength(26);
    const pending = await byState('PENDING');
    const v2 = (await doses()).filter((d) => d.schedule_version === 2);
    expect(pending.map((r) => r.dose_occurrence_id)).toEqual(v2.map((d) => d.id));
    // The 08:00 Manila dose (2 h ago) still reaches the inbox: its next dose isn't due yet.
    expect(await byState('AVAILABLE')).toEqual([
      expect.objectContaining({ trigger_at_utc: SECOND }),
    ]);
  });

  it('cancels the future reminders of a voided prescription', async () => {
    const { rx, pass, sql, byState } = await setup();
    const p = await rx();
    await pass(START.toISOString());
    await sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Entered twice', voided_at = ?
        WHERE id = ?`,
      ['2026-12-03T03:00:00.000Z', p.id],
    );
    await pass('2026-12-03T04:00:00.000Z');
    expect(await byState('PENDING')).toEqual([]);
    expect(await byState('CANCELED')).toHaveLength(28);
  });

  it('suppresses on archive and creates nothing on restore', async () => {
    const { rx, pass, sql, pet, byState, schedules, doses } = await (async () => {
      const s = await setup();
      const schedules = () =>
        s.db.read((c) =>
          c.all<{ suppressed_by_archive: number }>(
            'SELECT suppressed_by_archive FROM reminder_schedules',
          ),
        );
      return { ...s, schedules };
    })();
    await rx();
    await pass(START.toISOString());
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-12-03T03:00:00.000Z', pet.id]);
    await pass('2026-12-03T04:00:00.000Z');
    expect(await byState('SUPPRESSED')).toHaveLength(28);
    expect(await schedules()).toEqual([{ suppressed_by_archive: 1 }]);

    await sql('UPDATE pets SET archived_at = NULL WHERE id = ?', [pet.id]);
    await pass('2026-12-03T05:00:00.000Z');
    expect(await doses()).toHaveLength(28);
    expect(await byState('PENDING')).toEqual([]);
  });

  it('keeps every pending reminder linked to its dose when the schedule version moves', async () => {
    const { rx, pass, sql, reminders, ownerId, deps } = await setup();
    const p = await rx();
    await pass(START.toISOString());
    await sql(
      `DELETE FROM prescription_times WHERE prescription_id = ? AND local_time = '20:00:00'`,
      [p.id],
    );
    await pass('2026-12-03T03:00:00.000Z');
    await sql(
      `INSERT INTO prescription_times (id, owner_id, prescription_id, local_time)
       VALUES (?, ?, ?, '20:00:00')`,
      [deps.newId(), ownerId, p.id],
    );
    await pass('2026-12-03T04:00:00.000Z');
    const pending = (await reminders()).filter((r) => r.state === 'PENDING');
    expect(pending).toHaveLength(28);
    for (const r of pending) expect(r.occurrence_key).toBe(`dose:${r.dose_occurrence_id}`);
  });

  it('leaves vaccine reminders working in the same pass', async () => {
    const { rx, pass, vaccines, pet, reminders } = await setup();
    await rx();
    await vaccines.create({
      petId: pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-20',
    });
    await pass(START.toISOString());
    expect((await reminders()).filter((r) => r.kind === 'VACCINE')).toEqual([
      expect.objectContaining({ state: 'PENDING', trigger_at_utc: '2026-12-13T01:00:00.000Z' }),
    ]);
  });
});

describe('prescription source: checkSource', () => {
  async function ready() {
    const s = await setup();
    const p = await s.rx();
    await s.pass(START.toISOString());
    const first = (await s.reminders())[0]!;
    return { ...s, p, first, check: (id: string) => s.repo(START.toISOString()).checkSource(id) };
  }

  it('is available for a valid dose', async () => {
    const { check, first, p, pet } = await ready();
    expect(await check(first.id)).toEqual({
      available: true,
      kind: 'PRESCRIPTION',
      petId: pet.id,
      recordId: p.id,
      doseOccurrenceId: first.dose_occurrence_id,
    });
  });

  it('is unavailable for an invalidated dose, a voided prescription or an archived pet', async () => {
    const cases: ((s: Awaited<ReturnType<typeof ready>>) => Promise<unknown>)[] = [
      (s) =>
        s.sql('UPDATE dose_occurrences SET invalidated_at = ? WHERE id = ?', [
          START.toISOString(),
          s.first.dose_occurrence_id!,
        ]),
      (s) =>
        s.sql(
          `UPDATE care_records SET status = 'VOIDED', void_reason = 'x', voided_at = ? WHERE id = ?`,
          [START.toISOString(), s.p.id],
        ),
      (s) => s.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [START.toISOString(), s.pet.id]),
    ];
    for (const change of cases) {
      const s = await ready();
      await change(s);
      expect(await s.check(s.first.id)).toEqual({ available: false });
    }
  });

  it("is unavailable for cancelled, suppressed, unknown and other owners' reminders", async () => {
    for (const state of ['CANCELED', 'SUPPRESSED']) {
      const s = await ready();
      await s.sql('UPDATE reminder_occurrences SET state = ? WHERE id = ?', [state, s.first.id]);
      expect(await s.check(s.first.id)).toEqual({ available: false });
    }
    const s = await ready();
    expect(await s.check('01900000-0000-7000-8000-0000000000ff')).toEqual({ available: false });
    expect(await s.check('nope')).toEqual({ available: false });

    const other = await addOtherOwnerPet(s.db);
    const { createPrescriptionRepository } =
      await import('../prescriptions/prescription-repository');
    await createPrescriptionRepository(s.db, s.deps, other.ownerId).create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: 'As directed',
      startsOn: '2026-12-03',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['09:00'],
    });
    // `addOtherOwnerPet` makes no reminder settings row; reconcile needs one.
    await s.db.write(['reminder_preferences'], (c) =>
      c.run(
        'INSERT INTO reminder_preferences (owner_id, created_at, updated_at) VALUES (?, ?, ?)',
        [other.ownerId, START.toISOString(), START.toISOString()],
      ),
    );
    await createRemindersRepository(s.db, s.deps, other.ownerId).reconcile();
    const theirs = await s.db.read((c) =>
      c.get<{ id: string }>('SELECT id FROM reminder_occurrences WHERE owner_id = ? LIMIT 1', [
        other.ownerId,
      ]),
    );
    expect(theirs).toBeDefined();
    expect(await s.check(theirs!.id)).toEqual({ available: false });
  });
});

describe('prescription source: stopped prescriptions', () => {
  it('wants no reminders for a stopped prescription, past-dose ones included', async () => {
    const { rx, pass, sql, byState } = await setup();
    const p = await rx();
    await pass(START.toISOString());
    expect((await byState('PENDING')).length).toBeGreaterThan(0);
    await sql(
      `UPDATE prescriptions SET stopped_at = ?, schedule_version = schedule_version + 1
                WHERE record_id = ?`,
      ['2026-12-03T04:00:00.000Z', p.id],
    );
    await pass('2026-12-03T13:00:00.000Z');
    expect(await byState('PENDING')).toEqual([]);
  });
});

describe('prescription source: logged doses', () => {
  const DAY2_01 = '2026-12-04T01:00:00.000Z';

  it('cancels the pending reminder of a logged dose on the next pass', async () => {
    const { rx, pass, doses, logAt, reminders } = await setup();
    await rx();
    await pass(START.toISOString());
    const first = (await doses())[0]!;
    await logAt(START.toISOString(), first.id);
    await pass(START.toISOString());
    const rows = await reminders();
    expect(rows.find((r) => r.dose_occurrence_id === first.id)!.state).toBe('CANCELED');
    expect(rows.filter((r) => r.state === 'PENDING')).toHaveLength(27);
  });

  it('keeps the expiry of the dose before a logged dose at the logged dose time', async () => {
    const { rx, pass, doses, logAt, reminders, owner } = await setup();
    await rx({ startsOn: '2026-12-02' });
    await pass(START.toISOString());
    // Log today's 20:00 Manila dose (12:00Z), then move the owner to Los Angeles. That dose stays
    // (logged) but is off the new schedule, whose times are 16:00Z and 04:00Z.
    const logged = (await doses())[0]!;
    await logAt(START.toISOString(), logged.id);
    await owner.update({ version: (await owner.get()).version, timeZone: 'America/Los_Angeles' });
    await pass(START.toISOString());
    const before = (await reminders()).find(
      (r) => r.trigger_at_utc === '2026-12-03T04:00:00.000Z',
    )!;
    expect(before.state).toBe('PENDING');

    // After the logged instant, before the schedule's next dose (16:00Z): the earlier dose's
    // reminder ended at the logged dose time, so it is no longer shown.
    await pass('2026-12-03T13:00:00.000Z');
    const rows = await reminders();
    expect(rows.find((r) => r.id === before.id)!.state).toBe('SUPPRESSED');
    expect(rows.find((r) => r.dose_occurrence_id === logged.id)!.state).toBe('CANCELED');
  });

  it('leaves an available reminder available when its dose is logged later', async () => {
    const { rx, pass, doses, logAt, reminders, repo } = await setup();
    await rx();
    await pass(START.toISOString());
    const first = (await doses())[0]!;
    const at = '2026-12-03T12:01:00.000Z';
    await pass(at);
    await logAt(at, first.id);
    await pass(at);
    const row = (await reminders()).find((r) => r.dose_occurrence_id === first.id)!;
    expect(row.state).toBe('AVAILABLE');
    expect(await repo(at).checkSource(row.id)).toMatchObject({
      available: true,
      kind: 'PRESCRIPTION',
      doseOccurrenceId: first.id,
    });
  });

  it("leaves another prescription's reminder at the same time pending", async () => {
    const { rx, pass, doses, logAt, reminders } = await setup();
    await rx();
    await rx({ medicationName: 'Cerenia' });
    await pass(START.toISOString());
    const dose = (await doses()).find((d) => d.scheduled_at_utc === FIRST)!;
    expect((await doses()).filter((d) => d.scheduled_at_utc === FIRST)).toHaveLength(2);
    await logAt(START.toISOString(), dose.id);
    await pass(START.toISOString());
    const rows = (await reminders()).filter((r) => r.trigger_at_utc === FIRST);
    expect(rows.map((r) => r.state).sort()).toEqual(['CANCELED', 'PENDING']);
  });

  it('never writes a dose log while reconciling', async () => {
    const { rx, pass, doses, logAt, logRows, handOff, reminders } = await setup();
    await rx();
    await pass(START.toISOString());
    expect(await logRows()).toEqual([]);
    await handOff((await reminders())[0]!.id);
    await pass('2026-12-03T12:01:00.000Z');
    await pass(DAY2_01);
    expect(await logRows()).toEqual([]);
    await logAt(DAY2_01, (await doses())[1]!.id, 'SKIPPED');
    const before = await logRows();
    await pass(DAY2_01);
    await pass('2026-12-05T00:00:00.000Z');
    expect(await logRows()).toEqual(before);
  });
});

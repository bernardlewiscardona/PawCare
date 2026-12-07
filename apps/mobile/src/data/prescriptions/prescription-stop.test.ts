import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput } from '../types';
import { createRemindersRepository } from '../reminders/reminders-repository';
import { createPrescriptionRepository } from './prescription-repository';

// Manila is UTC+8, no daylight saving. Doses at 08:00 and 20:00 Manila = 00:00Z and 12:00Z.
const FIRST_PASS = '2026-12-03T02:00:00.000Z';
// 10:00 on 5 Dec in Manila.
const NOW = '2026-12-05T02:00:00.000Z';

async function setup(startsOn = '2026-12-01') {
  const data = await openReadyTestData({ now: new Date(FIRST_PASS) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const rx = (over: Partial<CreatePrescriptionInput> = {}) =>
    data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn,
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      ...over,
    });
  const depsAt = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  const reminders = (iso: string) => createRemindersRepository(data.db, depsAt(iso), data.ownerId);
  const stopper = (iso = NOW) => createPrescriptionRepository(data.db, depsAt(iso), data.ownerId);
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'prescriptions', 'dose_occurrences', 'dose_logs'], (c) =>
      c.run(query, params),
    );
  const doses = () =>
    data.db.read((c) =>
      c.all<{ id: string; scheduled_at_utc: string; invalidated_at: string | null }>(
        'SELECT id, scheduled_at_utc, invalidated_at FROM dose_occurrences ORDER BY scheduled_at_utc',
      ),
    );
  const log = async (scheduledAt: string) => {
    const dose = (await doses()).find((d) => d.scheduled_at_utc === scheduledAt)!;
    await sql(
      `INSERT INTO dose_logs (id, owner_id, dose_occurrence_id, status, acted_at, actor_owner_id,
         created_at, updated_at) VALUES (?, ?, ?, 'TAKEN', ?, ?, ?, ?)`,
      [data.deps.newId(), data.ownerId, dose.id, NOW, data.ownerId, NOW, NOW],
    );
  };
  /** A prescription with doses already generated. */
  const seeded = async (over: Partial<CreatePrescriptionInput> = {}) => {
    const p = await rx(over);
    await reminders(FIRST_PASS).reconcile();
    return p;
  };
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DataError);
    return error as DataError;
  };
  return { ...data, pet, rx, seeded, reminders, stopper, sql, doses, log, failure };
}

describe('prescriptions.stop: now', () => {
  it('stops at now, bumps both versions and invalidates future unlogged doses only', async () => {
    const { seeded, stopper, doses, db } = await setup();
    const p = await seeded();
    const before = await doses();
    const stopped = await stopper().stop({ id: p.id, version: p.version });

    expect(stopped.stoppedAt).toBe(NOW);
    expect(stopped.lifecycle).toBe('STOPPED');
    expect(stopped.version).toBe(p.version + 1);
    expect(stopped.updatedAt).toBe(NOW);
    expect(await stopper().get(p.id)).toEqual(stopped);

    const sv = await db.read((c) =>
      c.get<{ schedule_version: number }>('SELECT schedule_version FROM prescriptions'),
    );
    expect(sv!.schedule_version).toBe(2);

    const after = await doses();
    for (const d of after) {
      const was = before.find((b) => b.id === d.id)!;
      if (d.scheduled_at_utc >= NOW) expect(d.invalidated_at).toBe(NOW);
      else expect(d.invalidated_at).toBe(was.invalidated_at);
    }
    expect(after.some((d) => d.scheduled_at_utc < NOW && d.invalidated_at === null)).toBe(true);

    const changes = await db.read((c) =>
      c.all<{ entity_type: string; action: string; fields: string; entity_version: number }>(
        `SELECT entity_type, action, fields, entity_version FROM change_log
          WHERE action = 'prescription.stopped'`,
      ),
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      entity_type: 'care_record',
      entity_version: p.version + 1,
    });
    expect(JSON.parse(changes[0]!.fields)).toEqual(['stoppedAt', 'scheduleVersion']);
  });
});

describe('prescriptions.stop: at a chosen time', () => {
  it('invalidates unlogged doses from yesterday 09:00 on, keeping logged ones', async () => {
    const { seeded, stopper, doses, log } = await setup();
    const p = await seeded();
    // Yesterday (4 Dec) 20:00 Manila was logged.
    await log('2026-12-04T12:00:00.000Z');
    const stopped = await stopper().stop({
      id: p.id,
      version: p.version,
      at: { date: '2026-12-04', time: '09:00' },
    });
    expect(stopped.stoppedAt).toBe('2026-12-04T01:00:00.000Z');
    const byInstant = new Map((await doses()).map((d) => [d.scheduled_at_utc, d.invalidated_at]));
    expect(byInstant.get('2026-12-04T00:00:00.000Z')).toBeNull(); // 08:00, before the stop
    expect(byInstant.get('2026-12-04T12:00:00.000Z')).toBeNull(); // 20:00, logged
    expect(byInstant.get('2026-12-05T00:00:00.000Z')).toBe(NOW); // after, past
    expect(byInstant.get('2026-12-05T12:00:00.000Z')).toBe(NOW); // future
  });

  it('cancels a dose exactly at the stop time', async () => {
    const { seeded, stopper, doses } = await setup();
    const p = await seeded();
    await stopper().stop({
      id: p.id,
      version: p.version,
      at: { date: '2026-12-04', time: '08:00' },
    });
    const byInstant = new Map((await doses()).map((d) => [d.scheduled_at_utc, d.invalidated_at]));
    expect(byInstant.get('2026-12-04T00:00:00.000Z')).toBe(NOW);
    expect(byInstant.get('2026-12-03T12:00:00.000Z')).toBeNull();
  });

  it('at 00:00 on the start date invalidates every unlogged dose', async () => {
    const { seeded, stopper, doses } = await setup();
    const p = await seeded();
    await stopper().stop({
      id: p.id,
      version: p.version,
      at: { date: '2026-12-01', time: '00:00' },
    });
    expect((await doses()).every((d) => d.invalidated_at === NOW)).toBe(true);
  });

  it('reads the time in the prescription zone when it is pinned', async () => {
    const { seeded, stopper, sql } = await setup();
    const p = await seeded();
    await sql(`UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'Europe/London'`);
    const stopped = await stopper().stop({
      id: p.id,
      version: p.version,
      at: { date: '2026-12-04', time: '09:00' },
    });
    expect(stopped.stoppedAt).toBe('2026-12-04T09:00:00.000Z');
  });
});

describe('prescriptions.stop: errors', () => {
  it.each([
    [
      'in the future',
      { date: '2026-12-05', time: '11:00' },
      "The stop time can't be in the future.",
    ],
    [
      'before the start',
      { date: '2026-11-30', time: '23:00' },
      "The stop time can't be before the treatment started.",
    ],
  ])('rejects an at %s on the at field', async (_name, at, message) => {
    const { seeded, stopper, failure } = await setup();
    const p = await seeded();
    const error = await failure(stopper().stop({ id: p.id, version: p.version, at }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(error.details).toMatchObject({ fields: { at: [message] } });
  });

  it('rejects a time in a clock gap and a repeated time without a choice', async () => {
    const { rx, stopper, sql, failure } = await setup('2026-01-01');
    const p = await rx();
    await sql(`UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'America/New_York'`);
    const late = stopper('2026-12-05T02:00:00.000Z');
    const gap = await failure(
      late.stop({ id: p.id, version: p.version, at: { date: '2026-03-08', time: '02:30' } }),
    );
    expect(gap.details).toMatchObject({
      fields: {
        at: [
          "This time doesn't exist on that date because the clocks changed. Choose another time.",
        ],
      },
    });
    const twice = await failure(
      late.stop({ id: p.id, version: p.version, at: { date: '2026-11-01', time: '01:30' } }),
    );
    expect(twice.details).toMatchObject({
      fields: {
        at: ['This time happens twice on that date. Choose the earlier or the later one.'],
      },
    });
    const earlier = await late.stop({
      id: p.id,
      version: p.version,
      at: { date: '2026-11-01', time: '01:30', repeated: 'EARLIER' },
    });
    expect(earlier.stoppedAt).toBe('2026-11-01T05:30:00.000Z');
  });

  it('answers a stale version with CONFLICT and the current prescription', async () => {
    const { seeded, stopper, failure } = await setup();
    const p = await seeded();
    const error = await failure(stopper().stop({ id: p.id, version: p.version + 1 }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.details).toEqual({ current: await stopper().get(p.id) });
    expect((await stopper().get(p.id)).stoppedAt).toBeNull();
  });

  const NOT_CURRENT = 'Only a current treatment can be stopped.';
  it('refuses one already stopped', async () => {
    const { seeded, stopper, failure } = await setup();
    const p = await seeded();
    const stopped = await stopper().stop({ id: p.id, version: p.version });
    const error = await failure(stopper().stop({ id: p.id, version: stopped.version }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(JSON.stringify(error.details)).toContain(NOT_CURRENT);
  });

  it.each([
    ['planned', { startsOn: '2026-12-10' }],
    ['ended', { startsOn: '2026-12-01', endsOn: '2026-12-04' }],
  ])('refuses a %s prescription', async (_name, over) => {
    const { rx, stopper, failure } = await setup();
    const p = await rx(over);
    const error = await failure(stopper().stop({ id: p.id, version: p.version }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(JSON.stringify(error.details)).toContain(NOT_CURRENT);
  });

  it('refuses a voided prescription', async () => {
    const { rx, stopper, sql, failure } = await setup();
    const p = await rx();
    await sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Entered twice', voided_at = ? WHERE id = ?`,
      [FIRST_PASS, p.id],
    );
    const error = await failure(stopper().stop({ id: p.id, version: p.version }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(JSON.stringify(error.details)).toContain(NOT_CURRENT);
  });

  it('stops one whose end date is today', async () => {
    const { rx, stopper } = await setup();
    const p = await rx({ endsOn: '2026-12-05' });
    expect((await stopper().stop({ id: p.id, version: p.version })).lifecycle).toBe('STOPPED');
  });

  it('answers NOT_FOUND for an archived pet, unknown, malformed and other owners', async () => {
    const { rx, stopper, sql, pet, db, failure } = await setup();
    const p = await rx();
    const other = await addOtherOwnerPet(db);
    const otherOwnerRx = createPrescriptionRepository(
      db,
      { newId: () => crypto.randomUUID(), now: () => new Date(NOW) },
      other.ownerId,
    );
    expect((await failure(otherOwnerRx.stop({ id: p.id, version: p.version }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'not-a-uuid']) {
      expect((await failure(stopper().stop({ id, version: 1 }))).code).toBe(ErrorCode.NOT_FOUND);
    }
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, pet.id]);
    expect((await failure(stopper().stop({ id: p.id, version: p.version }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
  });

  it('reports a bad shape as field errors', async () => {
    const { rx, stopper, failure } = await setup();
    const p = await rx();
    const bad = async (input: unknown) =>
      (await failure(stopper().stop(input as never))).details as {
        fields: Record<string, string[]>;
      };
    expect((await bad({ id: p.id, version: p.version, extra: 1 })).fields).toHaveProperty('extra');
    expect((await bad({ id: p.id, version: '1' })).fields).toHaveProperty('version');
    expect(
      (await bad({ id: p.id, version: 1, at: { date: 5, time: '09:00' } })).fields,
    ).toHaveProperty('at');
    expect(
      (
        await bad({
          id: p.id,
          version: 1,
          at: { date: '2026-12-04', time: '09:00', repeated: 'x' },
        })
      ).fields,
    ).toHaveProperty('at');
    expect(
      (
        await bad({
          id: p.id,
          version: 1,
          at: { date: '2026-12-04', time: '09:00', repeat: 'EARLIER' },
        })
      ).fields,
    ).toHaveProperty('repeat');
    expect((await bad({ id: p.id, version: 1, at: 'yesterday' })).fields).toHaveProperty('at');
  });
});

describe('prescriptions.stop: afterwards', () => {
  it('generates no doses, cancels pending reminders and ends the daily schedule', async () => {
    const { seeded, stopper, reminders, db, doses } = await setup();
    const p = await seeded();
    expect(await stopper().hasDailySchedule()).toBe(true);
    const pendingReminders = () =>
      db.read((c) =>
        c.all<{ id: string }>(`SELECT id FROM reminder_occurrences WHERE state = 'PENDING'`),
      );
    expect((await pendingReminders()).length).toBeGreaterThan(0);
    await stopper().stop({ id: p.id, version: p.version });
    const count = (await doses()).length;
    await reminders(NOW).reconcile();
    expect((await doses()).length).toBe(count);
    expect(await pendingReminders()).toEqual([]);
    expect(await stopper().hasDailySchedule()).toBe(false);
  });

  it('after a stop, a notification for an invalidated dose is unavailable and a pre-stop one opens', async () => {
    const { seeded, stopper, reminders, db, doses } = await setup();
    const p = await seeded();
    // The 08:00 dose of 4 Dec is due (its reminder available); the 20:00 one is still ahead.
    await reminders('2026-12-04T01:00:00.000Z').reconcile();
    await stopper().stop({
      id: p.id,
      version: p.version,
      at: { date: '2026-12-04', time: '14:00' },
    });
    await reminders(NOW).reconcile();
    const all = await doses();
    const earlier = all.find((d) => d.scheduled_at_utc === '2026-12-04T00:00:00.000Z')!;
    const later = all.find((d) => d.scheduled_at_utc === '2026-12-04T12:00:00.000Z')!;
    const occurrenceOf = async (doseId: string) =>
      (
        await db.read((c) =>
          c.all<{ id: string; state: string }>(
            'SELECT id, state FROM reminder_occurrences WHERE dose_occurrence_id = ?',
            [doseId],
          ),
        )
      )[0]!;
    const laterRow = await occurrenceOf(later.id);
    const earlierRow = await occurrenceOf(earlier.id);
    expect(laterRow).toBeDefined();
    expect(await reminders(NOW).checkSource(laterRow.id)).toMatchObject({ available: false });
    expect(await reminders(NOW).checkSource(earlierRow.id)).toMatchObject({
      available: true,
      doseOccurrenceId: earlier.id,
    });
  });

  it('lists a stopped prescription with stoppedAt and STOPPED', async () => {
    const { seeded, stopper, pet } = await setup();
    const p = await seeded();
    const stopped = await stopper().stop({ id: p.id, version: p.version });
    const page = await stopper().listForPet(pet.id);
    expect(page.data).toEqual([stopped]);
    expect(page.data[0]).toMatchObject({ stoppedAt: NOW, lifecycle: 'STOPPED' });
  });
});

import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { createRemindersRepository } from '../reminders/reminders-repository';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput } from '../types';
import { createPrescriptionRepository } from '../prescriptions/prescription-repository';
import { createDoseRepository } from './dose-repository';

// Manila is UTC+8. Doses at 08:00 and 20:00 Manila = 00:00Z and 12:00Z.
const FIRST_PASS = '2026-12-03T02:00:00.000Z';
// 10:00 on 5 Dec in Manila.
const NOW = '2026-12-05T02:00:00.000Z';
const EARLIER_TODAY = '2026-12-05T00:00:00.000Z';
const LATER_TODAY = '2026-12-05T12:00:00.000Z';
const TOMORROW = '2026-12-06T00:00:00.000Z';
const YESTERDAY = '2026-12-04T12:00:00.000Z';

async function setup(now = NOW) {
  const data = await openReadyTestData({ now: new Date(FIRST_PASS) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const depsAt = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  const rx = async (over: Partial<CreatePrescriptionInput> = {}) => {
    const p = await data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-01',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      ...over,
    });
    await createRemindersRepository(data.db, depsAt(FIRST_PASS), data.ownerId).reconcile();
    return p;
  };
  const doses = createDoseRepository(data.db, depsAt(now), data.ownerId);
  const at = (iso: string) => createDoseRepository(data.db, depsAt(iso), data.ownerId);
  const stopper = createPrescriptionRepository(data.db, depsAt(now), data.ownerId);
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'prescriptions', 'dose_occurrences', 'dose_logs'], (c) =>
      c.run(query, params),
    );
  const idOf = async (scheduledAt: string) =>
    (await data.db.read((c) =>
      c.get<{ id: string }>('SELECT id FROM dose_occurrences WHERE scheduled_at_utc = ?', [
        scheduledAt,
      ]),
    ))!.id;
  const changes = () =>
    data.db.read((c) =>
      c.all<{ entity_type: string; entity_id: string; action: string; fields: string }>(
        `SELECT entity_type, entity_id, action, fields FROM change_log
          WHERE entity_type = 'dose_log' ORDER BY rowid`,
      ),
    );
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DataError);
    return error as DataError;
  };
  return { ...data, pet, rx, doses, at, stopper, sql, idOf, changes, failure, depsAt };
}

const MESSAGE = {
  notYet: 'You can log this dose on its day.',
  voided: 'This treatment was voided.',
  afterStop: 'This dose is after the treatment was stopped.',
};

describe('doses.log', () => {
  it.each(['TAKEN', 'SKIPPED'] as const)(
    'stores %s with the time and the owner',
    async (status) => {
      const { rx, doses, idOf, changes } = await setup();
      await rx();
      const id = await idOf(EARLIER_TODAY);
      const dose = await doses.log({ doseId: id, status });
      expect(dose.log).toEqual({ status, note: null, actedAt: NOW, version: 1, updatedAt: NOW });
      expect(dose.actionable).toBe(true);
      expect(await doses.get(id)).toEqual(dose);
      const rows = await changes();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ entity_type: 'dose_log', action: 'dose.logged' });
      expect(JSON.parse(rows[0]!.fields)).toEqual(['status']);
    },
  );

  it('logging a dose Taken never touches stock (IN-03)', async () => {
    const { rx, doses, idOf, db, inventory } = await setup();
    const p = await rx();
    const item = await inventory.create({
      name: 'Apoquel',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 30,
    });
    await db.write(['prescriptions'], (c) =>
      c.run('UPDATE prescriptions SET inventory_item_id = ? WHERE record_id = ?', [item.id, p.id]),
    );
    const stock = () =>
      db.read((c) => c.get<{ n: number }>('SELECT count(*) AS n FROM stock_transactions'));
    const before = await stock();
    await doses.log({ doseId: await idOf(EARLIER_TODAY), status: 'TAKEN' });
    expect(await stock()).toEqual(before);
    expect((await inventory.get(item.id)).physicalQuantity).toBe(30);
  });

  it('stores a trimmed note and lists "note" in the change log', async () => {
    const { rx, doses, idOf, changes, db, ownerId } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    const dose = await doses.log({ doseId: id, status: 'TAKEN', note: '  with food  ' });
    expect(dose.log!.note).toBe('with food');
    const stored = await db.read((c) =>
      c.get<{ id: string; actor_owner_id: string }>('SELECT id, actor_owner_id FROM dose_logs'),
    );
    expect(stored!.actor_owner_id).toBe(ownerId);
    const rows = await changes();
    expect(rows[0]!.entity_id).toBe(stored!.id);
    expect(JSON.parse(rows[0]!.fields)).toEqual(['status', 'note']);
    expect(rows[0]!.fields).not.toContain('with food');
  });

  it('stores a blank note as null and rejects 501 characters on note', async () => {
    const { rx, doses, idOf, failure } = await setup();
    await rx();
    const a = await idOf(EARLIER_TODAY);
    const b = await idOf(LATER_TODAY);
    expect((await doses.log({ doseId: a, status: 'TAKEN', note: '   ' })).log!.note).toBeNull();
    const error = await failure(doses.log({ doseId: b, status: 'TAKEN', note: 'x'.repeat(501) }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(error.details).toMatchObject({
      fields: { note: ['Enter a note of up to 500 characters.'] },
    });
    expect((await doses.get(b)).log).toBeNull();
  });

  it('lists only "status" in the change log for a blank note', async () => {
    const { rx, doses, idOf, changes } = await setup();
    await rx();
    await doses.log({ doseId: await idOf(EARLIER_TODAY), status: 'TAKEN', note: '   ' });
    expect(JSON.parse((await changes())[0]!.fields)).toEqual(['status']);
  });

  it('treats a blank note on a repeated tap as no note sent', async () => {
    const { rx, doses, idOf, changes } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    const first = await doses.log({ doseId: id, status: 'TAKEN', note: 'ok' });
    expect(await doses.log({ doseId: id, status: 'TAKEN', note: '   ' })).toEqual(first);
    expect(await changes()).toHaveLength(1);
  });

  it('is idempotent for the same status, and conflicts on anything else', async () => {
    const { rx, doses, idOf, changes, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    const first = await doses.log({ doseId: id, status: 'TAKEN', note: 'ok' });
    expect(await doses.log({ doseId: id, status: 'TAKEN', note: 'ok' })).toEqual(first);
    expect(await doses.log({ doseId: id, status: 'TAKEN' })).toEqual(first);
    expect(await changes()).toHaveLength(1);

    for (const input of [
      { doseId: id, status: 'TAKEN' as const, note: 'other' },
      { doseId: id, status: 'SKIPPED' as const },
    ]) {
      const error = await failure(doses.log(input));
      expect(error.code).toBe(ErrorCode.CONFLICT);
      expect(error.message).toBe(
        'This dose was changed elsewhere. Review the latest version and try again.',
      );
      expect(error.details).toEqual({ current: first });
    }
    expect(await doses.get(id)).toEqual(first);
    expect(await changes()).toHaveLength(1);
  });
});

describe('doses.log: which doses', () => {
  it('logs doses earlier and later today', async () => {
    const { rx, doses, idOf } = await setup();
    await rx();
    for (const t of [EARLIER_TODAY, LATER_TODAY, YESTERDAY]) {
      expect((await doses.log({ doseId: await idOf(t), status: 'TAKEN' })).log).not.toBeNull();
    }
  });

  it("refuses tomorrow's dose on doseId", async () => {
    const { rx, doses, idOf, failure } = await setup();
    await rx();
    const error = await failure(doses.log({ doseId: await idOf(TOMORROW), status: 'TAKEN' }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(error.details).toMatchObject({ fields: { doseId: [MESSAGE.notYet] } });
  });

  it('counts "today" in the prescription zone, not the owner zone', async () => {
    const { rx, doses, idOf, sql, failure } = await setup();
    await rx();
    const id = await idOf(TOMORROW);
    await sql(
      `UPDATE dose_occurrences SET scheduled_at_utc = '2026-12-05T23:30:00.000Z' WHERE id = ?`,
      [id],
    );
    // Tomorrow (6 Dec 07:30) in Manila.
    expect((await failure(doses.log({ doseId: id, status: 'TAKEN' }))).details).toMatchObject({
      fields: { doseId: [MESSAGE.notYet] },
    });
    // Pinned to London it is 23:30 on 5 Dec: today.
    await sql(`UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'Europe/London'`);
    expect((await doses.log({ doseId: id, status: 'TAKEN' })).timeZone).toBe('Europe/London');
  });

  it('answers a cancelled dose as not found', async () => {
    const { rx, doses, idOf, sql, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    await sql('UPDATE dose_occurrences SET invalidated_at = ? WHERE id = ?', [NOW, id]);
    expect((await failure(doses.log({ doseId: id, status: 'TAKEN' }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
    expect((await failure(doses.get(id))).code).toBe(ErrorCode.NOT_FOUND);
  });

  it("logs an Ended prescription's past dose", async () => {
    const { rx, doses, idOf } = await setup();
    await rx({ startsOn: '2026-12-01', endsOn: '2026-12-04' });
    const dose = await doses.log({ doseId: await idOf(YESTERDAY), status: 'SKIPPED' });
    expect(dose.log!.status).toBe('SKIPPED');
  });

  it('blocks logging and correcting for a voided prescription', async () => {
    const { rx, doses, idOf, sql, failure } = await setup();
    const p = await rx();
    const logged = await idOf(YESTERDAY);
    const log = await doses.log({ doseId: logged, status: 'TAKEN' });
    await sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Wrong pet', voided_at = ? WHERE id = ?`,
      [NOW, p.id],
    );
    const error = await failure(doses.log({ doseId: await idOf(EARLIER_TODAY), status: 'TAKEN' }));
    expect(error.details).toMatchObject({ fields: { doseId: [MESSAGE.voided] } });
    const again = await failure(
      doses.correct({ doseId: logged, version: log.log!.version, status: 'SKIPPED' }),
    );
    expect(again.details).toMatchObject({ fields: { doseId: [MESSAGE.voided] } });
    expect((await doses.get(logged)).actionable).toBe(false);
  });

  it('cancels an unlogged dose on a Stop (not found), but a logged one can still be corrected', async () => {
    const { rx, doses, idOf, stopper, failure } = await setup();
    const p = await rx();
    const early = await doses.log({ doseId: await idOf(LATER_TODAY), status: 'TAKEN' });
    // Stopped yesterday 09:00 Manila: today's doses are after it.
    await stopper.stop({ id: p.id, version: p.version, at: { date: '2026-12-04', time: '09:00' } });
    const unlogged = await failure(doses.log({ doseId: await idOf(YESTERDAY), status: 'TAKEN' }));
    // Yesterday 20:00 was after the stop, so it was cancelled.
    expect(unlogged.code).toBe(ErrorCode.NOT_FOUND);
    const kept = await doses.get(early.id);
    expect(kept.actionable).toBe(true);
    const corrected = await doses.correct({
      doseId: early.id,
      version: 1,
      status: 'SKIPPED',
    });
    expect(corrected.log!.status).toBe('SKIPPED');
  });

  it('refuses an unlogged dose scheduled after the stop with the stop message', async () => {
    const { rx, doses, idOf, sql, failure } = await setup();
    await rx();
    // A stop whose cancellation missed the dose (set directly): checks the write rule itself.
    await sql(`UPDATE prescriptions SET stopped_at = '2026-12-05T01:00:00.000Z'`);
    const error = await failure(doses.log({ doseId: await idOf(LATER_TODAY), status: 'TAKEN' }));
    expect(error.details).toMatchObject({ fields: { doseId: [MESSAGE.afterStop] } });
    expect((await doses.log({ doseId: await idOf(EARLIER_TODAY), status: 'TAKEN' })).log).not.toBe(
      null,
    );
  });

  it('answers an archived pet, another owner and a malformed id as not found', async () => {
    const { rx, doses, idOf, sql, pet, db, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, pet.id]);
    expect((await failure(doses.log({ doseId: id, status: 'TAKEN' }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
    const other = await addOtherOwnerPet(db);
    const second = createDoseRepository(
      db,
      { newId: () => '', now: () => new Date(NOW) },
      other.ownerId,
    );
    expect((await failure(second.log({ doseId: id, status: 'TAKEN' }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
    expect((await failure(second.get(id))).code).toBe(ErrorCode.NOT_FOUND);
    expect((await failure(doses.log({ doseId: 'not-a-uuid', status: 'TAKEN' }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
  });

  it('rejects unknown keys and wrong types with field errors', async () => {
    const { rx, doses, idOf, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    const bad = async (input: unknown) =>
      (await failure(doses.log(input as never))).details as { fields: Record<string, string[]> };
    expect((await bad({ doseId: id, status: 'MISSED' })).fields.status).toBeDefined();
    expect((await bad({ doseId: id, status: 'TAKEN', extra: 1 })).fields.extra).toBeDefined();
    expect((await bad({ doseId: id, status: 'TAKEN', note: null })).fields.note).toBeDefined();
    expect((await bad({ status: 'TAKEN' })).fields.doseId).toBeDefined();
    expect((await bad({ doseId: id })).fields.status).toBeDefined();
  });
});

describe('doses.correct: which doses', () => {
  it('answers an archived pet, another owner and a malformed id as not found', async () => {
    const { rx, doses, idOf, sql, pet, db, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    await doses.log({ doseId: id, status: 'TAKEN' });
    const other = await addOtherOwnerPet(db);
    const second = createDoseRepository(
      db,
      { newId: () => '', now: () => new Date(NOW) },
      other.ownerId,
    );
    const input = { doseId: id, version: 1, status: 'SKIPPED' as const };
    expect((await failure(second.correct(input))).code).toBe(ErrorCode.NOT_FOUND);
    expect((await failure(doses.correct({ ...input, doseId: 'not-a-uuid' }))).code).toBe(
      ErrorCode.NOT_FOUND,
    );
    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, pet.id]);
    expect((await failure(doses.correct(input))).code).toBe(ErrorCode.NOT_FOUND);
  });
});

describe('doses.correct', () => {
  it('changes the status, bumping version and times, and logs the field name', async () => {
    const { rx, doses, at, idOf, changes } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    const first = await at('2026-12-05T01:00:00.000Z').log({ doseId: id, status: 'TAKEN' });
    const next = await doses.correct({
      doseId: id,
      version: first.log!.version,
      status: 'SKIPPED',
    });
    expect(next.log).toEqual({
      status: 'SKIPPED',
      note: null,
      actedAt: NOW,
      version: 2,
      updatedAt: NOW,
    });
    const rows = await changes();
    expect(rows[1]).toMatchObject({ action: 'dose.log_corrected' });
    expect(JSON.parse(rows[1]!.fields)).toEqual(['status']);
  });

  it('changes only the note, and null clears it', async () => {
    const { rx, doses, idOf, changes } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    await doses.log({ doseId: id, status: 'TAKEN', note: 'old' });
    const a = await doses.correct({ doseId: id, version: 1, note: ' new ' });
    expect(a.log).toMatchObject({ status: 'TAKEN', note: 'new', version: 2 });
    const b = await doses.correct({ doseId: id, version: 2, note: null });
    expect(b.log).toMatchObject({ note: null, version: 3 });
    const rows = await changes();
    expect(JSON.parse(rows[1]!.fields)).toEqual(['note']);
    expect(JSON.parse(rows[2]!.fields)).toEqual(['note']);
  });

  it('conflicts on a stale version and returns the current dose', async () => {
    const { rx, doses, idOf, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    await doses.log({ doseId: id, status: 'TAKEN' });
    const current = await doses.correct({ doseId: id, version: 1, status: 'SKIPPED' });
    const error = await failure(doses.correct({ doseId: id, version: 1, status: 'TAKEN' }));
    expect(error.code).toBe(ErrorCode.CONFLICT);
    expect(error.details).toEqual({ current });
    expect((await doses.get(id)).log!.status).toBe('SKIPPED');
  });

  it('returns the dose unchanged, with no new version or change row, when nothing changed', async () => {
    const { rx, doses, idOf, changes } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    const logged = await doses.log({ doseId: id, status: 'TAKEN', note: 'ok' });
    expect(await doses.correct({ doseId: id, version: 1 })).toEqual(logged);
    expect(await doses.correct({ doseId: id, version: 1, status: 'TAKEN', note: 'ok' })).toEqual(
      logged,
    );
    expect(await changes()).toHaveLength(1);
  });

  it('answers an unlogged dose as not found, and has no way to remove a log', async () => {
    const { rx, doses, idOf, failure } = await setup();
    await rx();
    const error = await failure(
      doses.correct({ doseId: await idOf(EARLIER_TODAY), version: 1, status: 'TAKEN' }),
    );
    expect(error.code).toBe(ErrorCode.NOT_FOUND);
    expect(Object.keys(doses).sort()).toEqual(['correct', 'get', 'listForPrescription', 'log']);
  });

  it('rejects bad shapes and a long note', async () => {
    const { rx, doses, idOf, failure } = await setup();
    await rx();
    const id = await idOf(EARLIER_TODAY);
    await doses.log({ doseId: id, status: 'TAKEN' });
    const bad = async (input: unknown) =>
      (await failure(doses.correct(input as never))).details as {
        fields: Record<string, string[]>;
      };
    expect((await bad({ doseId: id, status: 'TAKEN' })).fields.version).toBeDefined();
    expect((await bad({ doseId: id, version: 1, extra: 1 })).fields.extra).toBeDefined();
    expect((await bad({ doseId: id, version: 1, status: 'X' })).fields.status).toBeDefined();
    expect((await bad({ doseId: id, version: 1, note: 5 })).fields.note).toBeDefined();
    expect(
      (await bad({ doseId: id, version: 1, note: 'x'.repeat(501) })).fields.note,
    ).toBeDefined();
  });
});

describe('doses: the day boundary', () => {
  it('lists up to the end of today in the prescription zone, not the owner zone or UTC', async () => {
    const { rx, doses, sql } = await setup();
    const p = await rx();
    // 02:00Z on 5 Dec is still 4 Dec in Los Angeles (UTC-8): doses before 08:00Z on 5 Dec count.
    await sql(`UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'America/Los_Angeles'`);
    const listed = (await doses.listForPrescription(p.id, { limit: 100 })).data.map(
      (d) => d.scheduledAt,
    );
    expect(listed[0]).toBe(EARLIER_TODAY);
    expect(listed).not.toContain(LATER_TODAY);
  });

  it('keeps a logged dose listed and correctable when its day moves past today', async () => {
    const { rx, doses, idOf, sql, failure } = await setup();
    const p = await rx();
    const logged = await doses.log({ doseId: await idOf(LATER_TODAY), status: 'TAKEN' });
    // Auckland is UTC+13: 12:00Z on 5 Dec is 01:00 on 6 Dec there, and "now" is still 5 Dec.
    await sql(`UPDATE prescriptions SET follows_owner_zone = 0, time_zone = 'Pacific/Auckland'`);
    const listed = (await doses.listForPrescription(p.id, { limit: 100 })).data.map(
      (d) => d.scheduledAt,
    );
    expect(listed).toContain(LATER_TODAY);
    expect(listed).not.toContain(TOMORROW);
    expect((await doses.get(logged.id)).actionable).toBe(true);
    const corrected = await doses.correct({ doseId: logged.id, version: 1, status: 'SKIPPED' });
    expect(corrected.log!.status).toBe('SKIPPED');
    // An unlogged dose in the same position is neither listed nor loggable.
    const error = await failure(doses.log({ doseId: await idOf(TOMORROW), status: 'TAKEN' }));
    expect(error.details).toMatchObject({ fields: { doseId: [MESSAGE.notYet] } });
  });
});

describe('doses.listForPrescription and get', () => {
  it("lists newest first up to the end of today, without tomorrow's or cancelled doses", async () => {
    const { rx, doses, idOf, sql } = await setup();
    const p = await rx();
    await sql('UPDATE dose_occurrences SET invalidated_at = ? WHERE scheduled_at_utc = ?', [
      NOW,
      '2026-12-04T00:00:00.000Z',
    ]);
    const page = await doses.listForPrescription(p.id, { limit: 100 });
    const times = page.data.map((d) => d.scheduledAt);
    expect(times).toEqual([LATER_TODAY, EARLIER_TODAY, YESTERDAY, '2026-12-03T12:00:00.000Z']);
    expect(page.nextCursor).toBeNull();
    expect(page.data[0]).toEqual(await doses.get(await idOf(LATER_TODAY)));
    expect(page.data[0]).toMatchObject({
      prescriptionId: p.id,
      petId: p.petId,
      timeZone: 'Asia/Manila',
      log: null,
      actionable: true,
    });
  });

  it('pages by 20 by default, up to 100, with a cursor', async () => {
    const { rx, doses } = await setup('2026-12-16T02:00:00.000Z');
    const p = await rx();
    const first = await doses.listForPrescription(p.id);
    expect(first.data).toHaveLength(20);
    expect(first.nextCursor).toBe(first.data[19]!.id);
    const second = await doses.listForPrescription(p.id, { limit: 100, cursor: first.nextCursor! });
    expect(second.data.length).toBeGreaterThan(0);
    expect(second.data[0]!.scheduledAt < first.data[19]!.scheduledAt).toBe(true);
    const ids = [...first.data, ...second.data].map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    const error = await doses.listForPrescription(p.id, { limit: 101 }).catch((e: unknown) => e);
    expect((error as DataError).code).toBe(ErrorCode.VALIDATION_FAILED);
  });

  it('rejects a cursor from another prescription, and unknown prescriptions', async () => {
    const { rx, doses, failure, db } = await setup();
    const a = await rx();
    const b = await rx({ medicationName: 'Other' });
    const bFirst = (await doses.listForPrescription(b.id, { limit: 1 })).data[0]!;
    const error = await failure(doses.listForPrescription(a.id, { cursor: bFirst.id }));
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(error.details).toMatchObject({ fields: { cursor: expect.any(Array) } });
    expect((await failure(doses.listForPrescription('not-a-uuid'))).code).toBe(ErrorCode.NOT_FOUND);
    const other = await addOtherOwnerPet(db);
    const second = createDoseRepository(
      db,
      { newId: () => '', now: () => new Date(NOW) },
      other.ownerId,
    );
    expect((await failure(second.listForPrescription(a.id))).code).toBe(ErrorCode.NOT_FOUND);
  });

  it('marks voided, archived-pet and after-stop unlogged doses as not actionable', async () => {
    const { rx, doses, sql, pet, idOf } = await setup();
    const p = await rx();
    const actionable = async () =>
      (await doses.listForPrescription(p.id)).data.map((d) => d.actionable);
    expect((await actionable()).every(Boolean)).toBe(true);

    await sql(`UPDATE prescriptions SET stopped_at = '2026-12-05T01:00:00.000Z'`);
    const flags = (await doses.listForPrescription(p.id)).data.map((d) => [
      d.scheduledAt,
      d.actionable,
    ]);
    expect(flags).toEqual([
      [LATER_TODAY, false],
      [EARLIER_TODAY, true],
      [YESTERDAY, true],
      ['2026-12-04T00:00:00.000Z', true],
      ['2026-12-03T12:00:00.000Z', true],
    ]);
    await sql(`UPDATE prescriptions SET stopped_at = NULL`);

    await sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Wrong pet', voided_at = ? WHERE id = ?`,
      [NOW, p.id],
    );
    expect((await actionable()).some(Boolean)).toBe(false);
    await sql(`UPDATE care_records SET status = 'ACTIVE', void_reason = NULL, voided_at = NULL`);

    await sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, pet.id]);
    const page = await doses.listForPrescription(p.id);
    expect(page.data.length).toBeGreaterThan(0);
    expect(page.data.some((d) => d.actionable)).toBe(false);
    expect((await doses.get(await idOf(EARLIER_TODAY))).actionable).toBe(false);
  });
});

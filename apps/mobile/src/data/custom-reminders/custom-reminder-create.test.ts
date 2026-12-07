import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { createCustomReminderRepository } from './custom-reminder-repository';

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
const NOW = new Date('2026-12-08T00:00:00Z');

const archivePet = (db: Database, id: string) =>
  db.write(['pets'], (c) =>
    c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), id]),
  );

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const at = (now: Date) =>
    createCustomReminderRepository(data.db, { ...data.deps, now: () => now }, data.ownerId);
  return { ...data, pet, at, reminders: data.customReminders };
}

describe('custom reminders: create', () => {
  it('creates a one-off with its next alert', async () => {
    const { reminders, pet, db } = await setup();
    const created = await reminders.create({
      petId: pet.id,
      title: ' Buy food ',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'NONE',
    });
    expect(created).toMatchObject({
      petId: pet.id,
      title: 'Buy food',
      startDate: '2026-12-09',
      startTime: '07:00',
      repeatedTime: null,
      recurrence: 'NONE',
      endsOn: null,
      timeZone: 'Asia/Manila',
      enabled: true,
      status: 'ACTIVE',
      offReason: null,
      nextTriggerAt: '2026-12-08T23:00:00.000Z',
      version: 1,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    expect(await reminders.get(created.id)).toEqual(created);
    const schedules = await db.read((c) =>
      c.all<{ schedule_version: number }>(
        'SELECT schedule_version FROM reminder_schedules WHERE custom_reminder_id = ?',
        [created.id],
      ),
    );
    expect(schedules).toEqual([{ schedule_version: 1 }]);
    const log = await db.read((c) =>
      c.get<{ action: string; entity_type: string; fields: string }>(
        'SELECT action, entity_type, fields FROM change_log ORDER BY rowid DESC LIMIT 1',
      ),
    );
    expect(log).toEqual({
      action: 'custom_reminder.created',
      entity_type: 'custom_reminder',
      fields: '["title","startsAtLocal","recurrence","endsOn"]',
    });
    const all = await db.read((c) => c.all('SELECT * FROM change_log'));
    expect(JSON.stringify(all)).not.toContain('Buy food');
  });

  it('creates a daily with an end date', async () => {
    const { reminders, pet } = await setup();
    const created = await reminders.create({
      petId: pet.id,
      title: 'Drops',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'DAILY',
      endsOn: '2026-12-20',
    });
    expect(created).toMatchObject({
      recurrence: 'DAILY',
      endsOn: '2026-12-20',
      status: 'ACTIVE',
      nextTriggerAt: '2026-12-08T23:00:00.000Z',
    });
  });

  it('refuses a past time, a bad title and a misplaced end date together', async () => {
    const { reminders, pet, db } = await setup();
    const error = await rejection(
      reminders.create({
        petId: pet.id,
        title: '',
        startDate: '2026-12-08',
        startTime: '07:00',
        recurrence: 'NONE',
        endsOn: '2026-12-09',
      }),
    );
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(error)).toEqual({
      title: ['Enter a title of 1–150 characters.'],
      startTime: ['Choose a time in the future.'],
      endsOn: ['Only a daily reminder can have an end date.'],
    });
    expect(await db.read((c) => c.all('SELECT * FROM custom_reminders'))).toEqual([]);
    expect(await db.read((c) => c.all('SELECT * FROM reminder_schedules'))).toEqual([]);
  });

  it('refuses an end date before the start', async () => {
    const { reminders, pet } = await setup();
    const error = await rejection(
      reminders.create({
        petId: pet.id,
        title: 'Drops',
        startDate: '2026-12-10',
        startTime: '07:00',
        recurrence: 'DAILY',
        endsOn: '2026-12-09',
      }),
    );
    expect(fieldsOf(error)).toEqual({ endsOn: ["The end date can't be before the start date."] });
  });

  it('asks which of a repeated time', async () => {
    const data = await openReadyTestData({ now: new Date('2026-10-30T00:00:00Z') });
    await data.owner.update({ version: 2, timeZone: 'America/New_York' });
    const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
    const input = {
      petId: pet.id,
      title: 'Walk',
      startDate: '2026-11-01',
      startTime: '01:30',
      recurrence: 'NONE' as const,
    };
    const error = await rejection(data.customReminders.create(input));
    expect(fieldsOf(error)).toEqual({
      startTime: ['This time happens twice on that date. Choose the earlier or the later one.'],
    });
    const created = await data.customReminders.create({ ...input, repeated: 'LATER' });
    expect(created.repeatedTime).toBe('LATER');
    expect(created.nextTriggerAt).toBe('2026-11-01T06:30:00.000Z');
  });

  it('rejects bad shapes', async () => {
    const { reminders, pet } = await setup();
    const base = {
      petId: pet.id,
      title: 'Walk',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'NONE',
    };
    const fields = async (input: unknown) =>
      fieldsOf(await rejection(reminders.create(input as never)));
    expect(await fields({ ...base, extra: 1 })).toEqual({ extra: [NOT_ALLOWED] });
    for (const key of ['title', 'startDate', 'startTime', 'recurrence']) {
      const input: Record<string, unknown> = { ...base };
      delete input[key];
      expect(await fields(input)).toEqual({ [key]: [REQUIRED] });
    }
    expect(await fields({ ...base, recurrence: 'WEEKLY' })).toEqual({
      recurrence: ['Choose None or Daily.'],
    });
    expect(await fields({ ...base, repeated: 'BOTH' })).toEqual({ repeated: [INVALID] });
    expect(await fields({ ...base, endsOn: 5 })).toEqual({ endsOn: [INVALID] });
  });

  it("is not found for an archived, unknown or another owner's pet", async () => {
    const { reminders, pets, pet, db } = await setup();
    const other = await addOtherOwnerPet(db);
    const archived = await pets.create({ name: 'Old', species: 'DOG' });
    await archivePet(db, archived.id);
    const input = {
      title: 'Walk',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'NONE',
    } as const;
    for (const petId of [archived.id, '01900000-0000-7000-8000-0000000000ff', other.petId, 'x']) {
      expect((await rejection(reminders.create({ ...input, petId }))).code).toBe(
        ErrorCode.NOT_FOUND,
      );
    }
    expect(pet.id).toBeTruthy();
  });
});

describe('custom reminders: read', () => {
  it('lists per pet and for all pets', async () => {
    const { reminders, pets, pet, db } = await setup();
    const other = await pets.create({ name: 'Kiwi', species: 'DOG' });
    const make = (petId: string, startDate: string, startTime = '07:00') =>
      reminders.create({ petId, title: 'R', startDate, startTime, recurrence: 'NONE' });
    const c = await make(pet.id, '2026-12-11');
    const a = await make(pet.id, '2026-12-09');
    const b = await make(other.id, '2026-12-10');
    expect((await reminders.list()).data.map((r) => r.id)).toEqual([a.id, b.id, c.id]);
    expect((await reminders.list({ petId: pet.id })).data.map((r) => r.id)).toEqual([a.id, c.id]);

    const page = await reminders.list({ limit: 2 });
    expect(page.data.map((r) => r.id)).toEqual([a.id, b.id]);
    expect(page.nextCursor).toBe(b.id);
    const next = await reminders.list({ limit: 2, cursor: page.nextCursor! });
    expect(next).toEqual({ data: [expect.objectContaining({ id: c.id })], nextCursor: null });

    await archivePet(db, other.id);
    expect((await reminders.list()).data.map((r) => r.id)).toEqual([a.id, c.id]);
    const archived = (await reminders.list({ petId: other.id })).data;
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      status: 'DISABLED',
      offReason: 'PET_ARCHIVED',
      nextTriggerAt: null,
    });
    expect(await reminders.get(b.id)).toMatchObject({
      status: 'DISABLED',
      offReason: 'PET_ARCHIVED',
    });

    const stranger = await addOtherOwnerPet(db);
    for (const petId of [stranger.petId, '01900000-0000-7000-8000-0000000000ff']) {
      expect((await rejection(reminders.list({ petId }))).code).toBe(ErrorCode.NOT_FOUND);
    }
    expect((await rejection(reminders.get('nope'))).code).toBe(ErrorCode.NOT_FOUND);
    const bad = await rejection(reminders.list({ limit: 0, cursor: 'x' }));
    expect(bad.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(Object.keys(fieldsOf(bad))).toEqual(['limit', 'cursor']);
    const unknownCursor = await rejection(
      reminders.list({ cursor: '01900000-0000-7000-8000-0000000000ff' }),
    );
    expect(unknownCursor.code).toBe(ErrorCode.VALIDATION_FAILED);
  });

  it('pages 20 by default', async () => {
    const { reminders, pet } = await setup();
    for (let i = 0; i < 21; i++) {
      await reminders.create({
        petId: pet.id,
        title: `R${i}`,
        startDate: '2026-12-09',
        startTime: `${String(i).padStart(2, '0')}:00`,
        recurrence: 'NONE',
      });
    }
    const page = await reminders.list();
    expect(page.data).toHaveLength(20);
    expect(page.nextCursor).toBe(page.data[19].id);
  });

  it('derives PAST and ENDED', async () => {
    const { reminders, pet, at } = await setup();
    const once = await reminders.create({
      petId: pet.id,
      title: 'Once',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'NONE',
    });
    const daily = await reminders.create({
      petId: pet.id,
      title: 'Daily',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'DAILY',
      endsOn: '2026-12-11',
    });
    const later = at(new Date('2026-12-10T00:00:00Z')); // 2026-12-10 08:00 Manila
    expect(await later.get(once.id)).toMatchObject({ status: 'PAST', nextTriggerAt: null });
    expect(await later.get(daily.id)).toMatchObject({
      status: 'ACTIVE',
      nextTriggerAt: '2026-12-10T23:00:00.000Z',
    });
    const end = at(new Date('2026-12-11T00:00:00Z'));
    expect(await end.get(daily.id)).toMatchObject({ status: 'ENDED', nextTriggerAt: null });
  });

  it('marks an owner-disabled reminder DISABLED with reason OWNER', async () => {
    const { reminders, pet, db } = await setup();
    const r = await reminders.create({
      petId: pet.id,
      title: 'Once',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'NONE',
    });
    await db.write(['custom_reminders'], (c) =>
      c.run('UPDATE custom_reminders SET enabled = 0 WHERE id = ?', [r.id]),
    );
    expect(await reminders.get(r.id)).toMatchObject({
      status: 'DISABLED',
      offReason: 'OWNER',
      enabled: false,
      nextTriggerAt: null,
    });
  });

  it('reports PET_ARCHIVED over OWNER when the pet is archived and the owner turned it off', async () => {
    const { reminders, pet, db } = await setup();
    const r = await reminders.create({
      petId: pet.id,
      title: 'Once',
      startDate: '2026-12-09',
      startTime: '07:00',
      recurrence: 'NONE',
    });
    await db.write(['custom_reminders', 'pets'], async (c) => {
      await c.run('UPDATE custom_reminders SET enabled = 0 WHERE id = ?', [r.id]);
      await c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), pet.id]);
    });
    expect(await reminders.get(r.id)).toMatchObject({
      status: 'DISABLED',
      offReason: 'PET_ARCHIVED',
      enabled: false,
    });
  });
});

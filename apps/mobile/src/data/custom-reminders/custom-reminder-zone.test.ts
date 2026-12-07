import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { createRemindersRepository } from '../reminders/reminders-repository';
import { openReadyTestData } from '../testing/test-data';
import { createCustomReminderRepository } from './custom-reminder-repository';

// The owner starts in Asia/Manila (UTC+8): 2026-12-08T00:00Z is 08:00 local on 8 Dec.
const NOW = new Date('2026-12-08T00:00:00Z');

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const archivedPet = await data.pets.create({ name: 'Old Tom', species: 'CAT' });
  const pass = () => createRemindersRepository(data.db, data.deps, data.ownerId);
  const one = await data.customReminders.create({
    petId: pet.id,
    title: 'Buy food',
    startDate: '2026-12-09',
    startTime: '07:00',
    recurrence: 'NONE',
  });
  const daily = await data.customReminders.create({
    petId: pet.id,
    title: 'Brush teeth',
    startDate: '2026-12-09',
    startTime: '07:00',
    recurrence: 'DAILY',
    endsOn: '2026-12-10',
  });
  const old = await data.customReminders.create({
    petId: archivedPet.id,
    title: 'Old one',
    startDate: '2026-12-09',
    startTime: '07:00',
    recurrence: 'NONE',
  });
  await data.db.write(['pets'], (c) =>
    c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), archivedPet.id]),
  );
  await pass().reconcile();
  const moveToLondon = async () =>
    data.owner.update({
      version: (await data.owner.get()).version,
      timeZone: 'Europe/London',
    });
  const occurrences = () =>
    data.db.read((c) =>
      c.all<{ occurrence_key: string; trigger_at_utc: string; state: string }>(
        `SELECT occurrence_key, trigger_at_utc, state FROM reminder_occurrences
         ORDER BY occurrence_key, trigger_at_utc`,
      ),
    );
  return { ...data, pet, one, daily, old, pass, moveToLondon, occurrences };
}

describe('custom reminders: the owner changes time zone', () => {
  it('moves every reminder to the new zone', async () => {
    const { one, daily, old, moveToLondon, customReminders, db } = await setup();
    await moveToLondon();
    for (const r of [one, daily, old]) {
      expect(await customReminders.get(r.id)).toMatchObject({
        timeZone: 'Europe/London',
        version: 1,
        startTime: '07:00',
        updatedAt: r.updatedAt,
      });
    }
    const logs = await db.read((c) =>
      c.all<{ entity_id: string; fields: string; entity_version: number }>(
        `SELECT entity_id, fields, entity_version FROM change_log
          WHERE action = 'custom_reminder.zone_followed' ORDER BY entity_id`,
      ),
    );
    expect(logs).toHaveLength(3);
    expect(logs.every((l) => l.fields === '["timeZone"]' && l.entity_version === 1)).toBe(true);
    expect(logs.map((l) => l.entity_id).sort()).toEqual([one.id, daily.id, old.id].sort());
  });

  it('the wall time stays and the alerts move', async () => {
    const { one, moveToLondon, pass, occurrences } = await setup();
    await moveToLondon();
    await pass().reconcile();
    const rows = (await occurrences()).filter((o) =>
      o.occurrence_key.startsWith(`custom:${one.id}`),
    );
    // The 07:00 Manila alert (23:00Z the day before) is CANCELED; 07:00 London is PENDING.
    expect(rows.map((o) => [o.trigger_at_utc, o.state])).toEqual([
      ['2026-12-08T23:00:00.000Z', 'CANCELED'],
      ['2026-12-09T07:00:00.000Z', 'PENDING'],
    ]);
  });

  it('the end date is read in the new zone', async () => {
    const { daily, moveToLondon, pass, occurrences } = await setup();
    await moveToLondon();
    await pass().reconcile();
    const live = (await occurrences()).filter(
      (o) => o.occurrence_key.startsWith(`custom:${daily.id}`) && o.state === 'PENDING',
    );
    expect(live.map((o) => [o.occurrence_key, o.trigger_at_utc])).toEqual([
      [`custom:${daily.id}:2026-12-09`, '2026-12-09T07:00:00.000Z'],
      [`custom:${daily.id}:2026-12-10`, '2026-12-10T07:00:00.000Z'],
    ]);
  });

  it("judges a later edit in the owner's new zone", async () => {
    const { owner, customReminders, pet, deps, db, ownerId } = await setup();
    const r = await createCustomReminderRepository(db, deps, ownerId).create({
      petId: pet.id,
      title: 'Soon',
      startDate: '2026-12-08',
      startTime: '12:00', // 12:00 Manila, still ahead
      recurrence: 'NONE',
    });
    await owner.update({ version: (await owner.get()).version, timeZone: 'Pacific/Auckland' }); // 13:00 there: already past
    const e = await customReminders
      .update({ id: r.id, version: 1, startTime: '12:30' })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DataError);
    expect((e as DataError).code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(JSON.stringify((e as DataError).details)).toContain('Choose a time in the future.');
  });
});

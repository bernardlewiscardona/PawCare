import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { openReadyTestData } from '../testing/test-data';

async function setup() {
  const data = await openReadyTestData();
  const mochi = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const add = (scheduleMode: 'FIXED_DAILY' | 'AS_NEEDED' = 'FIXED_DAILY') =>
    data.prescriptions.create({
      petId: mochi.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-11-20',
      scheduleMode,
      dailyTimes: scheduleMode === 'FIXED_DAILY' ? ['08:00', '20:00'] : undefined,
    });
  const ownerVersion = async () => (await data.owner.get()).version;
  return { ...data, mochi, add, ownerVersion };
}

const stored = (db: Database, id: string) =>
  db.read((c) =>
    c.get<{ time_zone: string; schedule_version: number; version: number; updated_at: string }>(
      `SELECT p.time_zone, p.schedule_version, r.version, r.updated_at
       FROM prescriptions p JOIN care_records r ON r.id = p.record_id WHERE p.record_id = ?`,
      [id],
    ),
  );

const followLogs = (db: Database) =>
  db.read((c) =>
    c.all<{ entity_id: string; entity_version: number; fields: string }>(
      `SELECT entity_id, entity_version, fields FROM change_log
       WHERE action = 'prescription.zone_followed' ORDER BY entity_id`,
    ),
  );

describe("prescriptions follow the owner's zone", () => {
  it('moves a following prescription to the new zone and bumps its schedule', async () => {
    const { owner, prescriptions, add, db, ownerVersion } = await setup();
    const p = await add();
    await owner.update({ version: await ownerVersion(), timeZone: 'America/Los_Angeles' });

    expect(await prescriptions.get(p.id)).toEqual({ ...p, timeZone: 'America/Los_Angeles' });
    expect(await stored(db, p.id)).toEqual({
      time_zone: 'America/Los_Angeles',
      schedule_version: 2,
      version: 1,
      updated_at: p.updatedAt,
    });
    expect(await followLogs(db)).toEqual([
      {
        entity_id: p.id,
        entity_version: 1,
        fields: JSON.stringify(['timeZone', 'scheduleVersion']),
      },
    ]);
  });

  it('moves every following prescription, As needed included', async () => {
    const { owner, add, db, ownerVersion } = await setup();
    const a = await add();
    const b = await add('AS_NEEDED');
    await owner.update({ version: await ownerVersion(), timeZone: 'Europe/London' });
    for (const id of [a.id, b.id]) {
      expect(await stored(db, id)).toMatchObject({
        time_zone: 'Europe/London',
        schedule_version: 2,
      });
    }
    expect(await followLogs(db)).toHaveLength(2);
  });

  it('leaves a prescription pinned to its zone alone', async () => {
    const { owner, add, db, ownerVersion } = await setup();
    const p = await add();
    await db.write(['prescriptions'], (c) =>
      c.run('UPDATE prescriptions SET follows_owner_zone = 0 WHERE record_id = ?', [p.id]),
    );
    await owner.update({ version: await ownerVersion(), timeZone: 'America/Los_Angeles' });
    expect(await stored(db, p.id)).toMatchObject({ time_zone: 'Asia/Manila', schedule_version: 1 });
    expect(await followLogs(db)).toEqual([]);
  });

  it("moves an archived pet's prescription too", async () => {
    const { owner, add, db, mochi, ownerVersion } = await setup();
    const p = await add();
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T09:00:00.000Z', mochi.id]),
    );
    await owner.update({ version: await ownerVersion(), timeZone: 'America/Los_Angeles' });
    expect(await stored(db, p.id)).toMatchObject({ time_zone: 'America/Los_Angeles' });
  });

  it('moves nothing when the zone does not change', async () => {
    const { owner, add, db, ownerVersion } = await setup();
    const p = await add();
    await owner.update({ version: await ownerVersion(), displayName: 'Bea C' });
    await owner.update({ version: await ownerVersion(), timeZone: 'Asia/Manila' });
    expect(await stored(db, p.id)).toMatchObject({ time_zone: 'Asia/Manila', schedule_version: 1 });
    expect(await followLogs(db)).toEqual([]);
  });

  it('moves nothing when the owner update is stale', async () => {
    const { owner, add, db, ownerVersion } = await setup();
    const p = await add();
    const stale = (await ownerVersion()) - 1;
    const e = await owner.update({ version: stale, timeZone: 'America/Los_Angeles' }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(DataError);
    expect((e as DataError).code).toBe('CONFLICT');
    expect(await stored(db, p.id)).toMatchObject({ time_zone: 'Asia/Manila', schedule_version: 1 });
    expect(await followLogs(db)).toEqual([]);
  });
});

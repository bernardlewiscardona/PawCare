import { describe, expect, it } from 'vitest';
import { DataError } from '../errors';
import { addOtherOwnerPet, openReadyTestData, openTestData } from '../testing/test-data';

const declined = (data: Awaited<ReturnType<typeof openTestData>>) =>
  data.db.read((c) => c.all('SELECT owner_id, declined_zone FROM zone_prompt'));

describe('reminderPreferences.zonePrompt', () => {
  it('stays silent before profile setup', async () => {
    const { reminderPreferences } = await openTestData();
    expect(await reminderPreferences.zonePrompt('Asia/Manila')).toBeNull();
  });

  it("offers the phone's zone when it runs on a different clock", async () => {
    const { reminderPreferences } = await openReadyTestData();
    expect(await reminderPreferences.zonePrompt('Europe/Malta')).toEqual({
      phoneZone: 'Europe/Malta',
    });
  });

  it("stays silent when the phone's zone is the owner's or on the same clock", async () => {
    const { reminderPreferences } = await openReadyTestData();
    expect(await reminderPreferences.zonePrompt('Asia/Manila')).toBeNull();
    expect(await reminderPreferences.zonePrompt('Asia/Singapore')).toBeNull();
  });

  it('stays silent for an unknown phone zone', async () => {
    const { reminderPreferences } = await openReadyTestData();
    expect(await reminderPreferences.zonePrompt('Not/AZone')).toBeNull();
  });

  it('remembers a declined zone, and still asks about another one', async () => {
    const { reminderPreferences } = await openReadyTestData();
    await reminderPreferences.declineZone('Europe/Malta');
    expect(await reminderPreferences.zonePrompt('Europe/Malta')).toBeNull();
    expect(await reminderPreferences.zonePrompt('America/New_York')).toEqual({
      phoneZone: 'America/New_York',
    });
  });

  it('treats a declined zone as covering zones on the same clock', async () => {
    const { reminderPreferences } = await openReadyTestData();
    await reminderPreferences.declineZone('Europe/Paris');
    expect(await reminderPreferences.zonePrompt('Europe/Berlin')).toBeNull();
    expect(await reminderPreferences.zonePrompt('Europe/London')).toEqual({
      phoneZone: 'Europe/London',
    });
  });

  it("forgets the declined zone once the phone is back on the owner's clock", async () => {
    const data = await openReadyTestData();
    await data.reminderPreferences.declineZone('Europe/Malta');
    expect(await data.reminderPreferences.zonePrompt('Asia/Manila')).toBeNull();
    expect(await declined(data)).toEqual([]);
    expect(await data.reminderPreferences.zonePrompt('Europe/Malta')).toEqual({
      phoneZone: 'Europe/Malta',
    });
  });

  it("ignores another owner's declined zone", async () => {
    const data = await openReadyTestData();
    const other = await addOtherOwnerPet(data.db);
    await data.db.write(['zone_prompt'], (c) =>
      c.run('INSERT INTO zone_prompt (owner_id, declined_zone) VALUES (?, ?)', [
        other.ownerId,
        'Europe/Malta',
      ]),
    );
    expect(await data.reminderPreferences.zonePrompt('Europe/Malta')).toEqual({
      phoneZone: 'Europe/Malta',
    });
  });
});

describe('reminderPreferences.declineZone', () => {
  it('is a phone preference: no change log and no version', async () => {
    const data = await openReadyTestData();
    const logs = await data.db.read((c) => c.all('SELECT id FROM change_log'));
    await data.reminderPreferences.declineZone('Europe/Malta');
    await data.reminderPreferences.declineZone('America/New_York');
    expect(await data.db.read((c) => c.all('SELECT id FROM change_log'))).toEqual(logs);
    expect((await data.reminderPreferences.get()).version).toBe(1);
    expect(await declined(data)).toEqual([
      { owner_id: data.ownerId, declined_zone: 'America/New_York' },
    ]);
  });

  it('rejects an unknown zone', async () => {
    const { reminderPreferences } = await openReadyTestData();
    const e = await reminderPreferences.declineZone('x').catch((x) => x);
    expect(e).toBeInstanceOf(DataError);
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(e.details.fields)).toEqual(['phoneZone']);
  });
});

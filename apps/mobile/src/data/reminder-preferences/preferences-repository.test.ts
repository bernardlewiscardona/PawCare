import { describe, expect, it, vi } from 'vitest';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

const DEFAULTS = {
  pushEnabled: false,
  appointmentLeadMinutes: 1440,
  vaccineLeadDays: 7,
  dateOnlyDeliveryTime: '09:00',
  version: 1,
};

const prefLogs = (data: Awaited<ReturnType<typeof openReadyTestData>>) =>
  data.db.read((c) =>
    c.all<{
      entity_type: string;
      entity_id: string;
      entity_version: number;
      action: string;
      fields: string;
    }>(
      `SELECT entity_type, entity_id, entity_version, action, fields FROM change_log
       WHERE entity_type = 'reminder_preferences' ORDER BY id`,
    ),
  );

describe('reminderPreferences.get', () => {
  it('returns the defaults for a new owner', async () => {
    const { reminderPreferences } = await openReadyTestData();
    const prefs = await reminderPreferences.get();
    expect(prefs).toMatchObject(DEFAULTS);
    expect(prefs.updatedAt).toMatch(/Z$/);
  });
});

describe('reminderPreferences.update', () => {
  it('saves every allowed value and logs field names only', async () => {
    const data = await openReadyTestData();
    const saved = await data.reminderPreferences.update({
      version: 1,
      pushEnabled: true,
      appointmentLeadMinutes: 60,
      vaccineLeadDays: 1,
      dateOnlyDeliveryTime: '07:30',
    });
    expect(saved).toMatchObject({
      pushEnabled: true,
      appointmentLeadMinutes: 60,
      vaccineLeadDays: 1,
      dateOnlyDeliveryTime: '07:30',
      version: 2,
    });
    expect(await data.reminderPreferences.get()).toEqual(saved);
    const logs = await prefLogs(data);
    expect(logs).toEqual([
      {
        entity_type: 'reminder_preferences',
        entity_id: data.ownerId,
        entity_version: 2,
        action: 'reminder_preferences.updated',
        fields: JSON.stringify([
          'pushEnabled',
          'appointmentLeadMinutes',
          'vaccineLeadDays',
          'dateOnlyDeliveryTime',
        ]),
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain('07:30');
  });

  it('logs only the fields that changed', async () => {
    const data = await openReadyTestData();
    await data.reminderPreferences.update({
      version: 1,
      vaccineLeadDays: 1,
      appointmentLeadMinutes: 1440,
    });
    expect((await prefLogs(data)).map((l) => l.fields)).toEqual([
      JSON.stringify(['vaccineLeadDays']),
    ]);
  });

  it('reports every invalid field at once and saves nothing', async () => {
    const data = await openReadyTestData();
    const e = await rejection(
      data.reminderPreferences.update({
        version: 1,
        appointmentLeadMinutes: 120,
        vaccineLeadDays: 3,
        dateOnlyDeliveryTime: '25:00',
      }),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect((e.details as { fields: Record<string, string[]> }).fields).toEqual({
      appointmentLeadMinutes: ['Choose 24 hours or 1 hour before.'],
      vaccineLeadDays: ['Choose 7 days or 1 day before.'],
      dateOnlyDeliveryTime: ['Enter a time between 00:00 and 23:59.'],
    });
    expect(await data.reminderPreferences.get()).toMatchObject(DEFAULTS);
    expect(await prefLogs(data)).toEqual([]);
  });

  it('rejects unknown keys and wrong types', async () => {
    const { reminderPreferences } = await openReadyTestData();
    const e = await rejection(
      reminderPreferences.update({
        version: 1,
        pushEnabled: 'yes',
        appointmentLeadMinutes: '60',
        dateOnlyDeliveryTime: 900,
        quietHours: true,
      } as never),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect((e.details as { fields: Record<string, string[]> }).fields).toEqual({
      pushEnabled: [INVALID],
      appointmentLeadMinutes: [INVALID],
      dateOnlyDeliveryTime: [INVALID],
      quietHours: [NOT_ALLOWED],
    });
  });

  it('rejects a stale version even when it changes another field', async () => {
    const { reminderPreferences } = await openReadyTestData();
    const current = await reminderPreferences.update({ version: 1, vaccineLeadDays: 1 });
    const e = await rejection(
      reminderPreferences.update({ version: 1, appointmentLeadMinutes: 60 }),
    );
    expect(e.code).toBe('CONFLICT');
    expect((e.details as { current: unknown }).current).toEqual(current);
    expect(await reminderPreferences.get()).toEqual(current);
  });

  it('returns the row unchanged when nothing changes', async () => {
    const data = await openReadyTestData();
    const same = await data.reminderPreferences.update({
      version: 1,
      vaccineLeadDays: 7,
      dateOnlyDeliveryTime: '09:00',
    });
    expect(same).toMatchObject(DEFAULTS);
    expect(await prefLogs(data)).toEqual([]);
  });

  it('leaves nothing behind when the change log fails', async () => {
    const data = await openReadyTestData();
    vi.spyOn(data.deps, 'newId').mockReturnValue('bad');
    await expect(
      data.reminderPreferences.update({ version: 1, pushEnabled: true }),
    ).rejects.toThrow(/CHECK/);
    expect(await data.reminderPreferences.get()).toMatchObject(DEFAULTS);
  });

  it("never reads or changes another owner's preferences", async () => {
    const data = await openReadyTestData();
    const other = await addOtherOwnerPet(data.db);
    await data.db.write(['reminder_preferences'], (c) =>
      c.run(
        `INSERT INTO reminder_preferences (owner_id, vaccine_lead_days, created_at, updated_at)
         VALUES (?, 1, 'x', 'x')`,
        [other.ownerId],
      ),
    );
    expect(await data.reminderPreferences.get()).toMatchObject(DEFAULTS);
    await data.reminderPreferences.update({ version: 1, appointmentLeadMinutes: 60 });
    const theirs = await data.db.read((c) =>
      c.get(
        'SELECT appointment_lead_minutes, vaccine_lead_days, version FROM reminder_preferences WHERE owner_id = ?',
        [other.ownerId],
      ),
    );
    expect(theirs).toEqual({ appointment_lead_minutes: 1440, vaccine_lead_days: 1, version: 1 });
  });
});

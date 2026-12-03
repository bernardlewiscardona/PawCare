import { describe, expect, it } from 'vitest';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { vaccineSource } from './vaccine-source';

const ZONE = 'Asia/Manila';

async function setup(now = new Date('2026-12-03T00:00:00Z')) {
  const data = await openReadyTestData({ now });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const desired = async () => {
    const prefs = await data.reminderPreferences.get();
    return data.db.read((c) =>
      vaccineSource.desired(c, { ownerId: data.ownerId, zone: ZONE, prefs, now }),
    );
  };
  const vaccine = (nextDueOn?: string, vaccineName = 'Rabies') =>
    data.vaccines.create({ petId: pet.id, vaccineName, administeredOn: '2026-11-20', nextDueOn });
  return { ...data, pet, desired, vaccine };
}

describe('vaccineSource', () => {
  it('derives one reminder per due date, a lead time before it', async () => {
    const { vaccine, desired } = await setup();
    const v = await vaccine('2026-12-20');
    expect(await desired()).toEqual([
      {
        careRecordId: v.id,
        kind: 'VACCINE',
        occurrenceKey: `vaccine-due:${v.nextDue!.id}:2026-12-20`,
        plannedTrigger: '2026-12-13T01:00:00.000Z',
        lateTrigger: '2026-12-03T01:00:00.000Z',
      },
    ]);
  });

  it('uses the lead days and delivery time from the preferences', async () => {
    const { vaccine, desired, reminderPreferences } = await setup();
    await vaccine('2026-12-20');
    await reminderPreferences.update({
      version: 1,
      vaccineLeadDays: 1,
      dateOnlyDeliveryTime: '07:30',
    });
    expect((await desired())[0]!.plannedTrigger).toBe('2026-12-18T23:30:00.000Z');
  });

  it("falls back to today's delivery time once the lead time has passed", async () => {
    const { vaccine, desired } = await setup();
    await vaccine('2026-12-06');
    expect((await desired())[0]).toMatchObject({
      plannedTrigger: '2026-11-29T01:00:00.000Z',
      lateTrigger: '2026-12-03T01:00:00.000Z',
    });
  });

  it("falls back to tomorrow's delivery time when today's has gone", async () => {
    const { vaccine, desired } = await setup(new Date('2026-12-03T02:00:00Z'));
    await vaccine('2026-12-06');
    expect((await desired())[0]!.lateTrigger).toBe('2026-12-04T01:00:00.000Z');
  });

  it('notifies now when the next delivery would fall after the due date', async () => {
    const { vaccine, desired } = await setup(new Date('2026-12-03T02:00:00Z'));
    await vaccine('2026-12-03');
    expect((await desired())[0]!.lateTrigger).toBe('2026-12-03T02:00:00.000Z');
  });

  it("uses today's delivery time, not now, when due today and it is still ahead", async () => {
    const { vaccine, desired } = await setup();
    await vaccine('2026-12-03');
    expect((await desired())[0]!.lateTrigger).toBe('2026-12-03T01:00:00.000Z');
  });

  it("judges 'after the due date' in the owner zone, not UTC", async () => {
    // Los Angeles is UTC-8: 20:00 on 12-03 is 04:00Z on 12-04, a UTC date after the due date,
    // but still the due date locally, so the late reminder is that delivery, not now.
    const now = new Date('2026-12-03T10:00:00Z');
    const { vaccine, reminderPreferences, db, ownerId } = await setup(now);
    await vaccine('2026-12-03');
    await reminderPreferences.update({
      version: 1,
      vaccineLeadDays: 7,
      dateOnlyDeliveryTime: '20:00',
    });
    const prefs = await reminderPreferences.get();
    const [d] = await db.read((c) =>
      vaccineSource.desired(c, { ownerId, zone: 'America/Los_Angeles', prefs, now }),
    );
    expect(d!.lateTrigger).toBe('2026-12-04T04:00:00.000Z');
  });

  it('skips the late reminder for an overdue date', async () => {
    const { vaccine, desired } = await setup();
    await vaccine('2026-12-02');
    expect((await desired())[0]!.lateTrigger).toBeNull();
  });

  it('has nothing for a vaccine without a next due date', async () => {
    const { vaccine, desired } = await setup();
    await vaccine();
    expect(await desired()).toEqual([]);
  });

  it('leaves out fulfilled dates', async () => {
    const { vaccine, desired, db } = await setup();
    const a = await vaccine('2026-12-20');
    const b = await vaccine(undefined, 'Booster');
    await db.write(['vaccine_due_items'], (c) =>
      c.run('UPDATE vaccine_due_items SET fulfilled_by_vaccination_id = ? WHERE id = ?', [
        b.id,
        a.nextDue!.id,
      ]),
    );
    expect(await desired()).toEqual([]);
  });

  it('leaves out voided records', async () => {
    const { vaccine, desired, db } = await setup();
    const v = await vaccine('2026-12-20');
    await db.write(['care_records'], (c) =>
      c.run(
        `UPDATE care_records SET status = 'VOIDED', void_reason = 'Typo', voided_at = ? WHERE id = ?`,
        ['2026-12-03T00:00:00.000Z', v.id],
      ),
    );
    expect(await desired()).toEqual([]);
  });

  it('leaves out archived pets', async () => {
    const { vaccine, desired, db, pet } = await setup();
    await vaccine('2026-12-20');
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-12-03T00:00:00.000Z', pet.id]),
    );
    expect(await desired()).toEqual([]);
  });

  it("leaves out another owner's due dates", async () => {
    const { vaccine, desired, db } = await setup();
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
    expect((await desired()).map((d) => d.careRecordId)).toEqual([mine.id]);
  });
});

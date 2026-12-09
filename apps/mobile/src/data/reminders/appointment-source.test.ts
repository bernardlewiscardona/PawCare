import { describe, expect, it } from 'vitest';
import { seedAppointment } from '../appointments/appointment-test-setup';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { appointmentSource } from './appointment-source';

const NOW = new Date('2026-12-03T00:00:00.000Z');

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const desired = async () => {
    const prefs = await data.reminderPreferences.get();
    return data.db.read((c) =>
      appointmentSource.desired(c, { ownerId: data.ownerId, zone: 'Asia/Manila', prefs, now: NOW }),
    );
  };
  /** A Planned visit through AP-01, in UTC so the arithmetic stays plain. */
  const visit = (startDate: string, startTime: string) =>
    data.appointments.create({
      petId: pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate,
      startTime,
      timeZone: 'UTC',
      durationMinutes: 30,
    });
  const useLead = (appointmentLeadMinutes: 60 | 1440) =>
    data.reminderPreferences.update({ version: 1, appointmentLeadMinutes });
  return { ...data, pet, desired, visit, useLead };
}

describe('appointmentSource', () => {
  it('derives one reminder a day before a visit, never after its start', async () => {
    const { visit, desired } = await setup();
    const v = await visit('2026-12-05', '09:00');
    expect(await desired()).toEqual([
      {
        source: { kind: 'APPOINTMENT', id: v.id },
        occurrenceKey: `appointment:${v.id}:2026-12-05T09:00:00.000Z`,
        plannedTrigger: '2026-12-04T09:00:00.000Z',
        lateTrigger: '2026-12-05T08:00:00.000Z',
        expiresAt: '2026-12-05T09:00:00.000Z',
      },
    ]);
  });

  it('uses the lead time from the preferences', async () => {
    const { visit, desired, useLead } = await setup();
    await visit('2026-12-05', '09:00');
    await useLead(60);
    expect((await desired())[0]!.plannedTrigger).toBe('2026-12-05T08:00:00.000Z');
  });

  it('falls back to an hour before when the lead time has passed', async () => {
    const { visit, desired } = await setup();
    await visit('2026-12-03', '03:00');
    expect(await desired()).toMatchObject([
      { plannedTrigger: '2026-12-02T03:00:00.000Z', lateTrigger: '2026-12-03T02:00:00.000Z' },
    ]);
  });

  it.each([1440, 60] as const)(
    'gives no late reminder to a visit under an hour away (lead %i)',
    async (lead) => {
      const { visit, desired, useLead } = await setup();
      await useLead(lead);
      await visit('2026-12-03', '00:30');
      expect(await desired()).toMatchObject([{ lateTrigger: null }]);
    },
  );

  it('wants only Planned visits that have not started, of pets not archived', async () => {
    const { db, ownerId, pet, pets, desired } = await setup();
    const seed = (startsAt: string, status?: 'COMPLETED' | 'CANCELED' | 'MISSED', petId = pet.id) =>
      seedAppointment(db, ownerId, { petId, startsAt, status });
    await seed('2026-12-05T09:00:00.000Z', 'CANCELED');
    await seed('2026-12-05T09:00:00.000Z', 'COMPLETED');
    await seed('2026-12-05T09:00:00.000Z', 'MISSED');
    await seed('2026-12-02T23:00:00.000Z');
    await seed(NOW.toISOString());
    const archived = await pets.create({ name: 'Biscuit', species: 'DOG' });
    await seed('2026-12-05T09:00:00.000Z', undefined, archived.id);
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), archived.id]),
    );
    const wanted = await seed('2026-12-03T00:00:00.001Z');

    expect((await desired()).map((d) => d.source.id)).toEqual([wanted]);
  });

  it("never reads another owner's visits", async () => {
    const { db, desired } = await setup();
    const other = await addOtherOwnerPet(db);
    await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: '2026-12-05T09:00:00.000Z',
    });
    expect(await desired()).toEqual([]);
  });
});

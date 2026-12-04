import { describe, expect, it } from 'vitest';
import { openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput } from '../types';

// openReadyTestData's clock: 2026-11-24T08:00:00Z (16:00 in Manila).
async function setup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const rx = (over: Partial<CreatePrescriptionInput> = {}) =>
    data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-11-20',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00'],
      ...over,
    });
  const sql = (query: string, params: string[]) =>
    data.db.write(['pets', 'care_records'], (c) => c.run(query, params));
  return { ...data, pet, rx, sql };
}

describe('prescriptions.hasDailySchedule', () => {
  it('is false with no prescriptions or only As needed and Manual ones', async () => {
    const { prescriptions, rx } = await setup();
    expect(await prescriptions.hasDailySchedule()).toBe(false);
    await rx({ scheduleMode: 'AS_NEEDED', dailyTimes: undefined });
    await rx({ scheduleMode: 'MANUAL', dailyTimes: undefined });
    expect(await prescriptions.hasDailySchedule()).toBe(false);
  });

  it('is false for an ended, voided or archived-pet daily schedule', async () => {
    const ended = await setup();
    await ended.rx({ startsOn: '2026-11-01', endsOn: '2026-11-23' });
    expect(await ended.prescriptions.hasDailySchedule()).toBe(false);

    const voided = await setup();
    const p = await voided.rx();
    await voided.sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'x', voided_at = ? WHERE id = ?`,
      ['2026-11-24T07:00:00.000Z', p.id],
    );
    expect(await voided.prescriptions.hasDailySchedule()).toBe(false);

    const archived = await setup();
    await archived.rx();
    await archived.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [
      '2026-11-24T07:00:00.000Z',
      archived.pet.id,
    ]);
    expect(await archived.prescriptions.hasDailySchedule()).toBe(false);
  });

  it('is true for an active or planned daily schedule, the end date itself included', async () => {
    const active = await setup();
    await active.rx({ endsOn: '2026-11-24' });
    expect(await active.prescriptions.hasDailySchedule()).toBe(true);

    const planned = await setup();
    await planned.rx({ startsOn: '2026-12-10' });
    expect(await planned.prescriptions.hasDailySchedule()).toBe(true);
  });
});

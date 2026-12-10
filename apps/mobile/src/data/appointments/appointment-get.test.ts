import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { seedAppointment } from './appointment-test-setup';

const NOW = new Date('2026-12-09T12:00:00Z');

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  return { ...data, pet };
}

describe('appointments: get', () => {
  it('returns no cancel reason or outcome time for a new visit', async () => {
    const { appointments, pet } = await setup();
    const created = await appointments.create({
      petId: pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate: '2027-07-15',
      startTime: '09:00',
      timeZone: 'America/New_York',
      durationMinutes: 45,
    });
    expect(created).toMatchObject({ cancelReason: null, outcomeRecordedAt: null });
    expect(await appointments.get(created.id)).toMatchObject({
      cancelReason: null,
      outcomeRecordedAt: null,
    });
  });

  it('returns the reason of a canceled visit', async () => {
    const { appointments, pet, db, ownerId } = await setup();
    const id = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: '2026-12-20T09:00:00.000Z',
      status: 'CANCELED',
      cancelReason: 'Clinic closed',
    });
    expect(await appointments.get(id)).toMatchObject({
      status: 'CANCELED',
      cancelReason: 'Clinic closed',
      outcomeRecordedAt: null,
    });
  });

  it('returns when the outcome of a completed visit was recorded', async () => {
    const { appointments, pet, db, ownerId } = await setup();
    const id = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: '2026-12-01T09:00:00.000Z',
      status: 'COMPLETED',
      outcomeRecordedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(await appointments.get(id)).toMatchObject({
      status: 'COMPLETED',
      cancelReason: null,
      outcomeRecordedAt: '2026-12-01T10:00:00.000Z',
    });
  });

  it('gives canceledAt only to a canceled visit, from its last update', async () => {
    const { appointments, pet, db, ownerId } = await setup();
    for (const status of ['PLANNED', 'COMPLETED', 'MISSED'] as const) {
      const id = await seedAppointment(db, ownerId, {
        petId: pet.id,
        startsAt: '2026-12-01T09:00:00.000Z',
        status,
      });
      expect((await appointments.get(id)).canceledAt).toBeNull();
    }
    const id = await seedAppointment(db, ownerId, {
      petId: pet.id,
      startsAt: '2026-12-20T09:00:00.000Z',
      status: 'CANCELED',
    });
    const canceled = await appointments.get(id);
    expect(canceled.canceledAt).toBe(canceled.updatedAt);
    expect(canceled.canceledAt).not.toBeNull();
  });

  it("doesn't find another owner's visit", async () => {
    const { appointments, db } = await setup();
    const other = await addOtherOwnerPet(db);
    const id = await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: '2026-12-20T09:00:00.000Z',
    });
    const error = await appointments.get(id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataError);
    expect((error as DataError).code).toBe(ErrorCode.NOT_FOUND);
  });
});

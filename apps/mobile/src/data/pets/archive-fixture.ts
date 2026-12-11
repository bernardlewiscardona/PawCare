// Tests only: the shared setup of the PF-04 tests (archive, restore, reminders). Manila (UTC+8, no
// daylight saving): FIRST is 10:00 on 3 Dec, NOW 10:00 on 5 Dec, LATER 10:00 on 10 Dec.
import { expect } from 'vitest';
import { createAppointmentRepository } from '../appointments/appointment-repository';
import { DataError } from '../errors';
import { createRemindersRepository } from '../reminders/reminders-repository';
import { openReadyTestData } from '../testing/test-data';
import type { CreateAppointmentInput } from '../types';
import { createPetRepository } from './pet-repository';

export const FIRST = '2026-12-03T02:00:00.000Z';
export const NOW = '2026-12-05T02:00:00.000Z';
export const LATER = '2026-12-10T02:00:00.000Z';
export const BLOCKED =
  'This pet has planned visits. Record what happened or cancel them, then archive the pet.';
export const STALE = 'This pet was changed elsewhere. Review the latest version and try again.';

export async function failure(promise: Promise<unknown>): Promise<DataError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DataError);
  return error as DataError;
}

export async function setup() {
  const data = await openReadyTestData({ now: new Date(FIRST) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const depsAt = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  /** The pet repository at `iso` (default `NOW`). */
  const petsAt = (iso = NOW) => createPetRepository(data.db, depsAt(iso), data.ownerId);
  const remindersAt = (iso = NOW) => createRemindersRepository(data.db, depsAt(iso), data.ownerId);
  const appointmentsAt = (iso = FIRST) =>
    createAppointmentRepository(data.db, depsAt(iso), data.ownerId);
  /** A Planned visit for `pet`, entered at `FIRST` (default 20 Dec, 09:00 Manila). */
  const visit = (over: Partial<CreateAppointmentInput> = {}) =>
    appointmentsAt().create({
      petId: pet.id,
      title: 'Check-up',
      providerName: 'Dr Reyes',
      startDate: '2026-12-20',
      startTime: '09:00',
      timeZone: 'Asia/Manila',
      durationMinutes: 30,
      ...over,
    });
  const changeLog = () =>
    data.db.read((c) =>
      c.all<{ action: string; entity_id: string; entity_version: number; fields: string }>(
        `SELECT action, entity_id, entity_version, fields FROM change_log
          WHERE entity_type = 'pet' ORDER BY rowid`,
      ),
    );
  return { ...data, pet, petsAt, remindersAt, appointmentsAt, visit, changeLog };
}

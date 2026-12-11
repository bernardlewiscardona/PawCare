// Tests only: the shared setup of the PF-04 tests (archive, restore, reminders). Manila (UTC+8, no
// daylight saving): FIRST is 10:00 on 3 Dec, NOW 10:00 on 5 Dec, LATER 10:00 on 10 Dec.
import { expect } from 'vitest';
import { createAppointmentRepository } from '../appointments/appointment-repository';
import type { Database } from '../database';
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

/** Every reminder schedule whose source belongs to the pet. */
export const schedulesOf = (db: Database, petId: string) =>
  db.read((c) =>
    c.all<{
      id: string;
      kind: string;
      source_id: string;
      suppressed_by_archive: number;
      schedule_version: number;
    }>(
      `SELECT s.id, COALESCE(s.care_record_kind, 'CUSTOM') AS kind,
              COALESCE(s.care_record_id, s.custom_reminder_id) AS source_id,
              s.suppressed_by_archive, s.schedule_version
         FROM reminder_schedules s
         LEFT JOIN care_records r ON r.owner_id = s.owner_id AND r.id = s.care_record_id
         LEFT JOIN custom_reminders cr ON cr.owner_id = s.owner_id AND cr.id = s.custom_reminder_id
        WHERE COALESCE(r.pet_id, cr.pet_id) = ?
        ORDER BY kind, s.id`,
      [petId],
    ),
  );

/** Valid (not cancelled) doses of a prescription after `iso`. */
export const validDosesAfter = (db: Database, prescriptionId: string, iso: string) =>
  db.read((c) =>
    c.all<{ scheduled_at_utc: string }>(
      `SELECT scheduled_at_utc FROM dose_occurrences
        WHERE prescription_id = ? AND invalidated_at IS NULL AND scheduled_at_utc > ?`,
      [prescriptionId, iso],
    ),
  );

export const occurrencesOf = (db: Database, scheduleIds: string[]) =>
  db.read((c) =>
    c.all<{ schedule_id: string; state: string; trigger_at_utc: string }>(
      `SELECT schedule_id, state, trigger_at_utc FROM reminder_occurrences
        WHERE schedule_id IN (${scheduleIds.map(() => '?').join(', ') || 'NULL'})
        ORDER BY trigger_at_utc`,
      scheduleIds,
    ),
  );

/** A pet with one source of each kind, planned by a pass at `FIRST`. */
export async function withSources() {
  const t = await setup();
  const { pet } = t;
  const vaccination = await t.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
    nextDueOn: '2026-12-15',
  });
  const prescription = await t.prescriptions.create({
    petId: pet.id,
    medicationName: 'Apoquel 16 mg',
    doseInstructions: '1 tablet with food',
    startsOn: '2026-12-01',
    scheduleMode: 'FIXED_DAILY',
    dailyTimes: ['08:00', '20:00'],
  });
  const custom = await t.customReminders.create({
    petId: pet.id,
    title: 'Brush teeth',
    startDate: '2026-12-04',
    startTime: '09:00',
    recurrence: 'DAILY',
  });
  // Its reminder (24 hours before, 12:00 on 3 Dec Manila) is still ahead at FIRST.
  const visit = await t.visit({ startDate: '2026-12-04', startTime: '12:00' });
  await t.remindersAt(FIRST).reconcile();
  return { ...t, vaccination, prescription, custom, visit };
}

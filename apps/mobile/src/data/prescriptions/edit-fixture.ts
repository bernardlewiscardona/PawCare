// Tests only: the shared setup of the VC-02-EDIT tests (void, update, undo stop). Same clock and
// prescription as `prescription-stop.test.ts`: Manila (UTC+8, no daylight saving); doses at 08:00
// and 20:00 Manila are 00:00Z and 12:00Z.
import { expect } from 'vitest';
import { createCareDueRepository } from '../care-due/care-due-repository';
import { createDoseRepository } from '../doses/dose-repository';
import { DataError } from '../errors';
import { createRemindersRepository } from '../reminders/reminders-repository';
import type { SqlValue } from '../sql';
import { openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput, Prescription } from '../types';
import { createPrescriptionRepository } from './prescription-repository';

export const FIRST_PASS = '2026-12-03T02:00:00.000Z';
/** 10:00 on 5 Dec in Manila. */
export const NOW = '2026-12-05T02:00:00.000Z';
export const REASON = ['Enter a reason of 1–500 characters.'];
export const VOIDED = "This prescription was voided and can't be changed.";
export const STALE =
  'This prescription was changed elsewhere. Review the latest version and try again.';

export const fieldsOf = (e: DataError) =>
  (e.details as { fields: Record<string, string[]> }).fields;
export const currentOf = (e: DataError) => (e.details as { current: Prescription }).current;

export async function failure(promise: Promise<unknown>): Promise<DataError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DataError);
  return error as DataError;
}

export async function setup() {
  const data = await openReadyTestData({ now: new Date(FIRST_PASS) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const depsAt = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  /** The prescription repository at `iso` (default `NOW`). */
  const at = (iso = NOW) => createPrescriptionRepository(data.db, depsAt(iso), data.ownerId);
  const reminders = (iso = NOW) => createRemindersRepository(data.db, depsAt(iso), data.ownerId);
  const dosesAt = (iso = NOW) => createDoseRepository(data.db, depsAt(iso), data.ownerId);
  const careDueAt = (iso = NOW) => createCareDueRepository(data.db, depsAt(iso), data.ownerId);
  const rx = (over: Partial<CreatePrescriptionInput> = {}) =>
    data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      prescriberName: 'Dr Reyes',
      startsOn: '2026-12-01',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      ...over,
    });
  /** A prescription with doses generated at `FIRST_PASS`. */
  const seeded = async (over: Partial<CreatePrescriptionInput> = {}) => {
    const p = await rx(over);
    await reminders(FIRST_PASS).reconcile();
    return p;
  };
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'prescriptions', 'dose_occurrences', 'dose_logs'], (c) =>
      c.run(query, params),
    );
  const doses = (prescriptionId?: string) =>
    data.db.read((c) =>
      c.all<{
        id: string;
        scheduled_at_utc: string;
        schedule_version: number;
        invalidated_at: string | null;
      }>(
        `SELECT id, scheduled_at_utc, schedule_version, invalidated_at FROM dose_occurrences
          WHERE (? IS NULL OR prescription_id = ?) ORDER BY scheduled_at_utc, schedule_version`,
        [prescriptionId ?? null, prescriptionId ?? null],
      ),
    );
  /** Logs the valid dose at `scheduledAt` as Taken (raw insert, as the stop tests do). */
  const log = async (scheduledAt: string) => {
    const dose = (await doses()).find(
      (d) => d.scheduled_at_utc === scheduledAt && d.invalidated_at === null,
    )!;
    await sql(
      `INSERT INTO dose_logs (id, owner_id, dose_occurrence_id, status, acted_at, actor_owner_id,
         created_at, updated_at) VALUES (?, ?, ?, 'TAKEN', ?, ?, ?, ?)`,
      [data.deps.newId(), data.ownerId, dose.id, NOW, data.ownerId, NOW, NOW],
    );
    return dose.id;
  };
  const scheduleVersion = async (id: string) =>
    (await data.db.read((c) =>
      c.get<{ v: number }>('SELECT schedule_version AS v FROM prescriptions WHERE record_id = ?', [
        id,
      ]),
    ))!.v;
  const logs = () =>
    data.db.read((c) =>
      c.all<{ action: string; entity_id: string; entity_version: number; fields: string }>(
        'SELECT action, entity_id, entity_version, fields FROM change_log ORDER BY rowid',
      ),
    );
  /** Pending reminders of this prescription's schedule. */
  const pending = (prescriptionId: string) =>
    data.db.read((c) =>
      c.all<{ dose_occurrence_id: string | null; trigger_at_utc: string }>(
        `SELECT o.dose_occurrence_id, o.trigger_at_utc FROM reminder_occurrences o
           JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
          WHERE s.care_record_id = ? AND o.state = 'PENDING'`,
        [prescriptionId],
      ),
    );
  return {
    ...data,
    pet,
    at,
    reminders,
    dosesAt,
    careDueAt,
    rx,
    seeded,
    sql,
    doses,
    log,
    scheduleVersion,
    logs,
    pending,
  };
}

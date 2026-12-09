import {
  appointmentInterval,
  checkAppointmentDate,
  checkDate,
  checkDurationMinutes,
  checkTimeZone,
  isRuleError,
  localParts,
  normalizeAppointmentLocation,
  normalizeAppointmentNotes,
  normalizeAppointmentProvider,
  normalizeAppointmentTitle,
  normalizeProviderContact,
  overlapWarning,
  type FieldErrors,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import { insertCareRecord, readActivePet } from '../care-records/care-record';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { confirmationRequired, notFound, validationFailed } from '../errors';
import { UUID } from '../paging';
import type { SqlConnection } from '../sql';
import type { Appointment, AppointmentOverlap, CreateAppointmentInput } from '../types';
import { parseCreateAppointmentInput } from './appointment-input';

const MINUTE = 60_000;

export interface AppointmentRepository {
  /**
   * Records a Planned visit for an active pet, with its `care_records` parent and change log in
   * one write. The start is a local date and time in the entered `timeZone`. Errors in order:
   * shape (`VALIDATION_FAILED`), an archived, unknown or another owner's pet (`NOT_FOUND`), then
   * every field error together (`VALIDATION_FAILED`), then an overlapping Planned visit for the
   * same pet (`CONFIRMATION_REQUIRED` with `warnings.startTime` and `overlaps`; resend with
   * `confirmOverlap: true`). Saving books nothing with the clinic.
   */
  create(input: CreateAppointmentInput): Promise<Appointment>;
  /** Any status, archived pets included. Unknown or another owner's → `NOT_FOUND`. */
  get(id: string): Promise<Appointment>;
}

interface AppointmentFields {
  title: string;
  providerName: string;
  providerContact: string | null;
  location: string | null;
  notes: string | null;
  startsAt: string;
  endsAt: string;
  timeZone: string;
}

interface AppointmentRow {
  id: string;
  pet_id: string;
  title: string;
  provider_name: string;
  provider_contact: string | null;
  location: string | null;
  notes: string | null;
  starts_at_utc: string;
  ends_at_utc: string;
  time_zone: string;
  status: Appointment['status'];
  cancel_reason: string | null;
  outcome_recorded_at: string | null;
  provenance: 'OWNER_ENTERED';
  version: number;
  created_at: string;
  updated_at: string;
}

const SELECT_APPOINTMENT = `
  SELECT r.id, r.pet_id, a.title, a.provider_name, a.provider_contact, a.location, a.notes,
         a.starts_at_utc, a.ends_at_utc, a.time_zone, a.status, a.cancel_reason,
         a.outcome_recorded_at, r.provenance, r.version,
         r.created_at, r.updated_at
  FROM care_records r
  JOIN appointments a ON a.owner_id = r.owner_id AND a.record_id = r.id
  WHERE r.owner_id = ? AND r.id = ?`;

function toAppointment(row: AppointmentRow): Appointment {
  const start = localParts(row.starts_at_utc, row.time_zone);
  return {
    id: row.id,
    petId: row.pet_id,
    title: row.title,
    providerName: row.provider_name,
    providerContact: row.provider_contact,
    location: row.location,
    notes: row.notes,
    startsAt: row.starts_at_utc,
    endsAt: row.ends_at_utc,
    timeZone: row.time_zone,
    localStartDate: start.date,
    localStartTime: start.time,
    durationMinutes: (Date.parse(row.ends_at_utc) - Date.parse(row.starts_at_utc)) / MINUTE,
    status: row.status,
    cancelReason: row.cancel_reason,
    outcomeRecordedAt: row.outcome_recorded_at,
    provenance: row.provenance,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readAppointment(c: SqlConnection, ownerId: string, id: string) {
  if (!UUID.test(id)) return undefined;
  return c.get<AppointmentRow>(SELECT_APPOINTMENT, [ownerId, id]);
}

/** Every field rule; all failures are listed together. */
function normalizeAppointment(dto: CreateAppointmentInput, now: Date): AppointmentFields {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | { error: string }): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const optional = <T>(value: string | null | undefined, rule: (v: string) => T): T | null =>
    value === undefined || value === null ? null : rule(value);

  const title = take('title', normalizeAppointmentTitle(dto.title));
  const providerName = take('providerName', normalizeAppointmentProvider(dto.providerName));
  const providerContact = optional(dto.providerContact, (v) =>
    take('providerContact', normalizeProviderContact(v)),
  );
  const location = optional(dto.location, (v) => take('location', normalizeAppointmentLocation(v)));
  const notes = optional(dto.notes, (v) => take('notes', normalizeAppointmentNotes(v)));
  const timeZone = take('timeZone', checkTimeZone(dto.timeZone));
  // A past date is reported on the date; an earlier time today on the time.
  const date = take(
    'startDate',
    timeZone === undefined
      ? checkDate(dto.startDate)
      : checkAppointmentDate(dto.startDate, timeZone, now),
  );
  const duration = take('durationMinutes', checkDurationMinutes(dto.durationMinutes));

  let interval: { startsAt: string; endsAt: string } | undefined;
  if (timeZone !== undefined && date !== undefined && duration !== undefined) {
    interval = take(
      'startTime',
      appointmentInterval(
        { date, time: dto.startTime, repeated: dto.repeated },
        duration,
        timeZone,
        now,
      ),
    );
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return {
    title,
    providerName,
    providerContact,
    location,
    notes,
    startsAt: interval!.startsAt,
    endsAt: interval!.endsAt,
    timeZone,
  };
}

/**
 * Refuses, unless confirmed, a visit that overlaps another Planned visit for the same pet.
 * Intervals are half-open, so back-to-back visits don't overlap. A visit already in progress
 * counts. Nothing about clinic availability is implied.
 */
async function checkOverlap(
  c: SqlConnection,
  ownerId: string,
  petId: string,
  fields: AppointmentFields,
  confirmed: boolean,
): Promise<void> {
  if (confirmed) return;
  const rows = await c.all<{
    record_id: string;
    title: string;
    starts_at_utc: string;
    ends_at_utc: string;
    time_zone: string;
  }>(
    `SELECT record_id, title, starts_at_utc, ends_at_utc, time_zone FROM appointments
     WHERE owner_id = ? AND pet_id = ? AND status = 'PLANNED'
       AND starts_at_utc < ? AND ends_at_utc > ?
     ORDER BY starts_at_utc, record_id`,
    [ownerId, petId, fields.endsAt, fields.startsAt],
  );
  if (rows.length === 0) return;
  const overlaps: AppointmentOverlap[] = rows.map((row) => {
    const start = localParts(row.starts_at_utc, row.time_zone);
    const end = localParts(row.ends_at_utc, row.time_zone);
    return {
      id: row.record_id,
      title: row.title,
      localStartDate: start.date,
      localStartTime: start.time,
      localEndDate: end.date,
      localEndTime: end.time,
      timeZone: row.time_zone,
    };
  });
  const warnings = rows.map((row) =>
    overlapWarning({
      title: row.title,
      startsAt: row.starts_at_utc,
      endsAt: row.ends_at_utc,
      timeZone: row.time_zone,
    }),
  );
  throw confirmationRequired({ startTime: warnings }, { overlaps });
}

/** The change log's field names: the required ones, then each optional one that was set. */
function changedFields(fields: AppointmentFields): string[] {
  const names = ['title', 'providerName', 'startsAt', 'endsAt', 'timeZone'];
  for (const name of ['providerContact', 'location', 'notes'] as const) {
    if (fields[name] !== null) names.push(name);
  }
  return names;
}

export function createAppointmentRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): AppointmentRepository {
  return {
    async create(rawInput) {
      const dto = parseCreateAppointmentInput(rawInput);
      return db.write(['care_records', 'appointments', 'change_log'], async (c) => {
        const pet = await readActivePet(c, ownerId, dto.petId);
        if (!pet) throw notFound();
        const fields = normalizeAppointment(dto, deps.now());
        await checkOverlap(c, ownerId, pet.id, fields, dto.confirmOverlap === true);

        const id = deps.newId();
        const at = deps.now().toISOString();
        await insertCareRecord(c, {
          id,
          ownerId,
          petId: pet.id,
          kind: 'APPOINTMENT',
          occurrenceDate: localParts(fields.startsAt, fields.timeZone).date,
          at,
        });
        await c.run(
          `INSERT INTO appointments (record_id, owner_id, pet_id, title, provider_name, provider_contact, location, notes, starts_at_utc, ends_at_utc, time_zone)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            ownerId,
            pet.id,
            fields.title,
            fields.providerName,
            fields.providerContact,
            fields.location,
            fields.notes,
            fields.startsAt,
            fields.endsAt,
            fields.timeZone,
          ],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: id,
          entityVersion: 1,
          action: 'appointment.created',
          fields: changedFields(fields),
        });
        return toAppointment((await readAppointment(c, ownerId, id))!);
      });
    },

    async get(id) {
      const row = await db.read((c) => readAppointment(c, ownerId, id));
      if (!row) throw notFound();
      return toAppointment(row);
    },
  };
}

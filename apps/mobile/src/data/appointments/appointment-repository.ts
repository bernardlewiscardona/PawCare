import {
  appointmentInterval,
  checkAppointmentDate,
  checkDate,
  checkDeliveryTime,
  checkDurationMinutes,
  checkTimeZone,
  isRuleError,
  localParts,
  normalizeAppointmentLocation,
  normalizeAppointmentNotes,
  normalizeAppointmentProvider,
  normalizeAppointmentTitle,
  normalizeCancelReason,
  normalizeProviderContact,
  overlapWarning,
  type FieldErrors,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import { insertCareRecord, readActivePet, readOwnedPetId } from '../care-records/care-record';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { confirmationRequired, conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor } from '../paging';
import type { SqlConnection } from '../sql';
import type {
  Appointment,
  AppointmentListItem,
  AppointmentListQuery,
  AppointmentOverlap,
  AppointmentPage,
  AppointmentView,
  CancelAppointmentInput,
  CreateAppointmentInput,
  RecordAppointmentOutcomeInput,
  UpdateAppointmentInput,
} from '../types';
import {
  parseCancelAppointmentInput,
  parseCreateAppointmentInput,
  parseRecordAppointmentOutcomeInput,
  parseUpdateAppointmentInput,
} from './appointment-input';
import { parseAppointmentListQuery } from './appointment-list-input';
import { mergeAppointmentUpdate } from './appointment-update';

const MINUTE = 60_000;
const CONFLICT_MESSAGE =
  'This visit was changed elsewhere. Review the latest version and try again.';
const NOT_PLANNED_MESSAGE = "This visit is no longer planned, so it can't be changed.";
const OUTCOME_LABEL = { COMPLETED: 'Completed', MISSED: 'Missed' } as const;
const alreadyMarked = (status: keyof typeof OUTCOME_LABEL) =>
  `This visit is already marked ${OUTCOME_LABEL[status]}, so it can't be canceled.`;
const outcomeLocked = (status: keyof typeof OUTCOME_LABEL) =>
  `This visit is already marked ${OUTCOME_LABEL[status]}, so its outcome can't be changed.`;
const CANCELED_NO_OUTCOME = 'This visit was canceled, so no outcome can be recorded.';
const NOT_STARTED = 'You can record what happened once the visit has started.';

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
  /**
   * AP-02: one view of the diary, across all pets or one (`petId`, archived pets accepted).
   * UPCOMING: Planned visits that start after now, soonest first. NEEDS_UPDATE: Planned visits
   * whose start is now or earlier, newest first; time passing never completes a visit. HISTORY:
   * Completed, Canceled and Missed, newest first, with `status` and inclusive `from`/`to` on the
   * visit's local start date. Ties break by ID; one clock reading per call. A visit moves from
   * Upcoming to Needs Update without any write, so reload the view when the screen regains focus.
   * A malformed, unknown or another owner's `petId` is `NOT_FOUND`; a `cursor` that names no
   * visit of this owner (and pet) is `VALIDATION_FAILED`. The cursor marks a place in time, so a
   * visit that changed view between pages still continues the walk.
   */
  list(query: AppointmentListQuery): Promise<AppointmentPage>;
  /**
   * AP-03: edits a Planned visit (Needs Update included) and keeps its ID. Send `id`, `version`
   * and the fields to change. Only a new start date, time or zone must be in the future; other
   * edits, duration included, keep the stored start even when it has passed. Errors in order:
   * shape (`VALIDATION_FAILED`), an unknown, another owner's or an archived pet's visit
   * (`NOT_FOUND`), a visit no longer Planned (`CONFLICT`), a stale `version` (`CONFLICT`; both
   * carry `details.current`), every field error together (`VALIDATION_FAILED`), then, when the
   * start or end moved, an overlapping Planned visit (`CONFIRMATION_REQUIRED`, as in `create`).
   * An edit that changes nothing writes nothing. Reminders follow the visit with no call.
   */
  update(input: UpdateAppointmentInput): Promise<Appointment>;
  /**
   * AP-04: cancels a Planned visit (Upcoming or Needs Update; no cutoff) in the diary only. Show
   * `APPOINTMENT_CANCELED_MESSAGE` on the confirmation; nothing is sent to the clinic. `reason`
   * is optional (up to 500 characters; blank = none). Order: shape (`VALIDATION_FAILED`), an
   * unknown, another owner's or an archived pet's visit (`NOT_FOUND`), an already Canceled visit
   * (returned as stored, nothing written: a repeat or double tap is safe), Completed or Missed
   * (`CONFLICT` naming the status), a stale `version` (`CONFLICT`; both carry `details.current`),
   * then the reason (`VALIDATION_FAILED`). `canceledAt` says when. Reminders need no call.
   */
  cancel(input: CancelAppointmentInput): Promise<Appointment>;
  /**
   * AP-05: marks a Planned visit Completed or Missed once its start has passed (Needs Update), as
   * the owner chose; nothing ever records an outcome by itself. Saves the owner as actor and
   * `outcomeRecordedAt`. Order: shape (`VALIDATION_FAILED`), an unknown, another owner's or an
   * archived pet's visit (`NOT_FOUND`), the same outcome already recorded (returned as stored,
   * nothing written: a repeat or double tap is safe), the other outcome or Canceled (`CONFLICT`
   * naming it), a stale `version` (`CONFLICT`; all carry `details.current`), then a start still in
   * the future (`VALIDATION_FAILED` on `outcome`; cancel stays available). The visit is then
   * read-only. Reminders need no call.
   */
  recordOutcome(input: RecordAppointmentOutcomeInput): Promise<Appointment>;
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

const APPOINTMENT_FROM = `
  SELECT r.id, r.pet_id, a.title, a.provider_name, a.provider_contact, a.location, a.notes,
         a.starts_at_utc, a.ends_at_utc, a.time_zone, a.status, a.cancel_reason,
         a.outcome_recorded_at, r.provenance, r.version,
         r.created_at, r.updated_at
  FROM care_records r
  JOIN appointments a ON a.owner_id = r.owner_id AND a.record_id = r.id`;

const SELECT_APPOINTMENT = `${APPOINTMENT_FROM}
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
    // Canceled visits are read-only, so their last update is the cancel (AP-04 design).
    canceledAt: row.status === 'CANCELED' ? row.updated_at : null,
    provenance: row.provenance,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Each view's rows and direction: ASC reads forward in time from the cursor, DESC backward. The
 * Planned views compare the start with one bound clock reading (`?`); History doesn't.
 */
const VIEWS: Record<
  AppointmentView,
  { where: string; usesNow: boolean; direction: 'ASC' | 'DESC' }
> = {
  UPCOMING: {
    where: "a.status = 'PLANNED' AND a.starts_at_utc > ?",
    usesNow: true,
    direction: 'ASC',
  },
  NEEDS_UPDATE: {
    where: "a.status = 'PLANNED' AND a.starts_at_utc <= ?",
    usesNow: true,
    direction: 'DESC',
  },
  HISTORY: {
    where: "a.status IN ('COMPLETED', 'CANCELED', 'MISSED')",
    usesNow: false,
    direction: 'DESC',
  },
};

const SELECT_LIST = `
  SELECT r.id, r.pet_id, a.title, a.provider_name, a.provider_contact, a.location, a.notes,
         a.starts_at_utc, a.ends_at_utc, a.time_zone, a.status, a.cancel_reason,
         a.outcome_recorded_at, r.provenance, r.version, r.created_at, r.updated_at,
         p.name AS pet_name
  FROM appointments a
  JOIN care_records r ON r.owner_id = a.owner_id AND r.id = a.record_id
  JOIN pets p ON p.owner_id = a.owner_id AND p.id = a.pet_id`;

async function listAppointments(
  c: SqlConnection,
  ownerId: string,
  query: AppointmentListQuery & { limit: number },
  now: string,
): Promise<AppointmentPage> {
  let petId: string | null = null;
  if (query.petId !== undefined) {
    const owned = await readOwnedPetId(c, ownerId, query.petId);
    if (owned === undefined) throw notFound();
    petId = owned;
  }

  let after: { starts_at_utc: string; record_id: string } | undefined;
  if (query.cursor !== undefined) {
    after = await c.get<{ starts_at_utc: string; record_id: string }>(
      `SELECT starts_at_utc, record_id FROM appointments
       WHERE owner_id = ? AND record_id = ? AND (? IS NULL OR pet_id = ?)`,
      [ownerId, query.cursor, petId, petId],
    );
    if (!after) throw badCursor();
  }

  const { where, usesNow, direction } = VIEWS[query.view];
  const beyond = direction === 'ASC' ? '>' : '<';
  const rows = await c.all<AppointmentRow & { pet_name: string }>(
    `${SELECT_LIST}
     WHERE a.owner_id = ? AND ${where}
       AND (? IS NULL OR a.pet_id = ?)
       AND (? IS NULL OR a.status = ?)
       AND (? IS NULL OR r.occurrence_date >= ?)
       AND (? IS NULL OR r.occurrence_date <= ?)
       AND (? IS NULL OR (a.starts_at_utc, a.record_id) ${beyond} (?, ?))
     ORDER BY a.starts_at_utc ${direction}, a.record_id ${direction}
     LIMIT ?`,
    [
      ownerId,
      ...(usesNow ? [now] : []),
      petId,
      petId,
      query.status ?? null,
      query.status ?? null,
      query.from ?? null,
      query.from ?? null,
      query.to ?? null,
      query.to ?? null,
      after?.record_id ?? null,
      after?.starts_at_utc ?? null,
      after?.record_id ?? null,
      query.limit + 1,
    ],
  );
  const page = rows.slice(0, query.limit);
  return {
    data: page.map((row): AppointmentListItem => ({
      ...toAppointment(row),
      petName: row.pet_name,
    })),
    nextCursor: rows.length > query.limit ? page[page.length - 1].id : null,
  };
}

/**
 * The owner's visits with these IDs, in any status and of any pet, as `appointments.get` returns
 * them, keyed by ID (MR-03-AP: the health timeline's page). IDs that name no visit are left out.
 */
export async function readAppointments(
  c: SqlConnection,
  ownerId: string,
  ids: string[],
): Promise<Map<string, Appointment>> {
  if (ids.length === 0) return new Map();
  const rows = await c.all<AppointmentRow>(
    `${APPOINTMENT_FROM} WHERE r.owner_id = ? AND r.id IN (${ids.map(() => '?').join(', ')})`,
    [ownerId, ...ids],
  );
  return new Map(rows.map((row) => [row.id, toAppointment(row)]));
}

async function readAppointment(c: SqlConnection, ownerId: string, id: string) {
  if (!UUID.test(id)) return undefined;
  return c.get<AppointmentRow>(SELECT_APPOINTMENT, [ownerId, id]);
}

/** A visit whose pet isn't archived, in any status; `undefined` hides the rest. */
async function readActiveAppointment(c: SqlConnection, ownerId: string, id: string) {
  if (!UUID.test(id)) return undefined;
  return c.get<AppointmentRow>(
    `${SELECT_APPOINTMENT}
       AND EXISTS (SELECT 1 FROM pets p
                   WHERE p.owner_id = r.owner_id AND p.id = r.pet_id AND p.archived_at IS NULL)`,
    [ownerId, id],
  );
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

  // A malformed time is reported even when the date already failed.
  const time = take('startTime', checkDeliveryTime(dto.startTime));

  let interval: { startsAt: string; endsAt: string } | undefined;
  if (
    timeZone !== undefined &&
    date !== undefined &&
    duration !== undefined &&
    time !== undefined
  ) {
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
 * counts. `exceptId` is the visit being edited, which never overlaps itself. Nothing about clinic
 * availability is implied.
 */
async function checkOverlap(
  c: SqlConnection,
  ownerId: string,
  petId: string,
  interval: { startsAt: string; endsAt: string },
  confirmed: boolean,
  exceptId: string | null,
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
       AND (? IS NULL OR record_id <> ?)
     ORDER BY starts_at_utc, record_id`,
    [ownerId, petId, interval.endsAt, interval.startsAt, exceptId, exceptId],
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
  /** The stored visit and the merged edit, after the NOT_FOUND, CONFLICT and field checks. */
  const prepareUpdate = async (c: SqlConnection, dto: UpdateAppointmentInput) => {
    const row = await readActiveAppointment(c, ownerId, dto.id);
    if (!row) throw notFound();
    const current = toAppointment(row);
    if (current.status !== 'PLANNED') throw conflict(NOT_PLANNED_MESSAGE, current);
    if (current.version !== dto.version) throw conflict(CONFLICT_MESSAGE, current);
    return { current, merged: mergeAppointmentUpdate(current, dto, deps.now()) };
  };

  /** The stored visit and the reason, after the checks; `done` when it is already Canceled. */
  const prepareCancel = async (
    c: SqlConnection,
    dto: CancelAppointmentInput,
  ): Promise<{ done: Appointment } | { current: Appointment; reason: string | null }> => {
    const row = await readActiveAppointment(c, ownerId, dto.id);
    if (!row) throw notFound();
    const current = toAppointment(row);
    if (current.status === 'CANCELED') return { done: current };
    if (current.status !== 'PLANNED') throw conflict(alreadyMarked(current.status), current);
    if (current.version !== dto.version) throw conflict(CONFLICT_MESSAGE, current);
    const reason = normalizeCancelReason(dto.reason);
    if (isRuleError(reason)) throw validationFailed({ reason: [reason.error] });
    return { current, reason };
  };

  const prepareOutcome = async (
    c: SqlConnection,
    dto: RecordAppointmentOutcomeInput,
    now: Date,
  ): Promise<{ done: Appointment } | { current: Appointment }> => {
    const row = await readActiveAppointment(c, ownerId, dto.id);
    if (!row) throw notFound();
    const current = toAppointment(row);
    if (current.status === dto.outcome) return { done: current };
    if (current.status === 'COMPLETED' || current.status === 'MISSED') {
      throw conflict(outcomeLocked(current.status), current);
    }
    if (current.status === 'CANCELED') throw conflict(CANCELED_NO_OUTCOME, current);
    if (current.version !== dto.version) throw conflict(CONFLICT_MESSAGE, current);
    if (Date.parse(current.startsAt) > now.getTime()) {
      throw validationFailed({ outcome: [NOT_STARTED] });
    }
    return { current };
  };

  return {
    async create(rawInput) {
      const dto = parseCreateAppointmentInput(rawInput);
      return db.write(['care_records', 'appointments', 'change_log'], async (c) => {
        const pet = await readActivePet(c, ownerId, dto.petId);
        if (!pet) throw notFound();
        const fields = normalizeAppointment(dto, deps.now());
        await checkOverlap(c, ownerId, pet.id, fields, dto.confirmOverlap === true, null);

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

    async list(rawQuery) {
      const query = parseAppointmentListQuery(rawQuery);
      const now = deps.now().toISOString();
      return db.read((c) => listAppointments(c, ownerId, query, now));
    },

    async update(rawInput) {
      const dto = parseUpdateAppointmentInput(rawInput);
      // Refusals and an edit that changes nothing are answered from a read, so no watcher wakes.
      const first = await db.read((c) => prepareUpdate(c, dto));
      if (first.merged.fields.length === 0) return first.current;
      return db.write(['care_records', 'appointments', 'change_log'], async (c) => {
        // Re-check inside the write: a cancel or outcome may have landed in between.
        const { current, merged } = await prepareUpdate(c, dto);
        const { next, fields, startMoved } = merged;
        if (fields.length === 0) return current;
        if (fields.includes('startsAt') || fields.includes('endsAt')) {
          await checkOverlap(
            c,
            ownerId,
            current.petId,
            next,
            dto.confirmOverlap === true,
            current.id,
          );
        }

        const at = deps.now().toISOString();
        const { changes } = await c.run(
          `UPDATE care_records SET occurrence_date = ?, version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ?`,
          [localParts(next.startsAt, next.timeZone).date, at, ownerId, current.id, dto.version],
        );
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
        await c.run(
          `UPDATE appointments
              SET title = ?, provider_name = ?, provider_contact = ?, location = ?, notes = ?,
                  starts_at_utc = ?, ends_at_utc = ?, time_zone = ?,
                  schedule_version = schedule_version + ?
            WHERE owner_id = ? AND record_id = ?`,
          [
            next.title,
            next.providerName,
            next.providerContact,
            next.location,
            next.notes,
            next.startsAt,
            next.endsAt,
            next.timeZone,
            startMoved ? 1 : 0,
            ownerId,
            current.id,
          ],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: current.id,
          entityVersion: current.version + 1,
          action: 'appointment.updated',
          fields,
        });
        return toAppointment((await readAppointment(c, ownerId, current.id))!);
      });
    },

    async cancel(rawInput) {
      const dto = parseCancelAppointmentInput(rawInput);
      // Refusals and a repeat are answered from a read, so no watcher wakes.
      const first = await db.read((c) => prepareCancel(c, dto));
      if ('done' in first) return first.done;
      return db.write(['care_records', 'appointments', 'change_log'], async (c) => {
        // Re-check inside the write: another cancel, an edit or an outcome may have landed.
        const prepared = await prepareCancel(c, dto);
        if ('done' in prepared) return prepared.done;
        const { current, reason } = prepared;

        const { changes } = await c.run(
          `UPDATE care_records SET version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ?`,
          [deps.now().toISOString(), ownerId, current.id, dto.version],
        );
        // A safety net, as in `update`: the re-check above runs in this transaction, so a stale
        // version is refused before this point and no test can reach this line.
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
        await c.run(
          `UPDATE appointments SET status = 'CANCELED', cancel_reason = ?
            WHERE owner_id = ? AND record_id = ?`,
          [reason, ownerId, current.id],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: current.id,
          entityVersion: current.version + 1,
          action: 'appointment.canceled',
          fields: reason === null ? ['status'] : ['status', 'cancelReason'],
        });
        return toAppointment((await readAppointment(c, ownerId, current.id))!);
      });
    },

    async recordOutcome(rawInput) {
      const dto = parseRecordAppointmentOutcomeInput(rawInput);
      const now = deps.now();
      const first = await db.read((c) => prepareOutcome(c, dto, now));
      if ('done' in first) return first.done;
      return db.write(['care_records', 'appointments', 'change_log'], async (c) => {
        // Re-check inside the write: a cancel, an edit or the other outcome may have landed.
        const prepared = await prepareOutcome(c, dto, now);
        if ('done' in prepared) return prepared.done;
        const { current } = prepared;
        const at = now.toISOString();

        const { changes } = await c.run(
          `UPDATE care_records SET version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ?`,
          [at, ownerId, current.id, dto.version],
        );
        // A safety net, as in `cancel`: the re-check above runs in this transaction.
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
        await c.run(
          `UPDATE appointments SET status = ?, outcome_recorded_at = ?, outcome_actor_id = ?
            WHERE owner_id = ? AND record_id = ?`,
          [dto.outcome, at, ownerId, ownerId, current.id],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: current.id,
          entityVersion: current.version + 1,
          action: dto.outcome === 'COMPLETED' ? 'appointment.completed' : 'appointment.missed',
          fields: ['status', 'outcomeRecordedAt'],
        });
        return toAppointment((await readAppointment(c, ownerId, current.id))!);
      });
    },
  };
}

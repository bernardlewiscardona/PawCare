import {
  checkDailyTimes,
  checkEndDate,
  checkStartDate,
  checkStopTime,
  isRuleError,
  localDate,
  normalizeDoseInstructions,
  normalizeVoidReason,
  normalizeMedicationName,
  normalizePrescriberName,
  prescriptionLifecycle,
  type FieldErrors,
  type ScheduleMode,
} from '@pawcare/core';
import {
  beforeBirthWarning,
  insertCareRecord,
  readActivePet,
  readEditableCareRecord,
  readOwnedPetId,
  voidCareRecord,
} from '../care-records/care-record';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { confirmationRequired, conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor, parseVoidableListQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type {
  CreatePrescriptionInput,
  Prescription,
  PrescriptionPage,
  StopPrescriptionInput,
  VoidPrescriptionInput,
} from '../types';
import { readEligiblePrescriptions } from './eligibility';
import {
  parseCreatePrescriptionInput,
  parseStopPrescriptionInput,
  parseVoidPrescriptionInput,
} from './prescription-input';

const CONFLICT_MESSAGE =
  'This prescription was changed elsewhere. Review the latest version and try again.';
const VOIDED_MESSAGE = "This prescription was voided and can't be changed.";

export interface PrescriptionRepository {
  /** Records an owner-entered prescription and its daily times in one write. */
  create(input: CreatePrescriptionInput): Promise<Prescription>;
  /** Any status, archived pets included. Unknown or another owner's → `NOT_FOUND`. */
  get(id: string): Promise<Prescription>;
  /**
   * A pet's ACTIVE prescriptions, latest start first, ID as tiebreak; archived pets too. With
   * `includeVoided`, voided ones are listed in the same order (VC-02-EDIT's Show voided).
   */
  listForPet(
    petId: string,
    query?: { limit?: number; cursor?: string; includeVoided?: boolean },
  ): Promise<PrescriptionPage>;
  /**
   * RM-02-RX: whether any daily schedule still produces doses (fixed daily, not voided, pet not
   * archived, not Ended today in its zone). Decides whether the exact-alarm prompt is offered.
   */
  hasDailySchedule(): Promise<boolean>;
  /**
   * VC-03: the owner stops a current treatment, now or at a past time in the prescription's zone.
   * Unlogged doses from then on are cancelled (past ones too); logged doses stay. Unknown, another
   * owner's or archived pet → `NOT_FOUND`; stale `version` → `CONFLICT`; not current, or a bad `at`
   * → `VALIDATION_FAILED` (`at` errors are keyed `at`).
   */
  stop(input: StopPrescriptionInput): Promise<Prescription>;
  /**
   * VC-02-EDIT: voids a prescription in any lifecycle, with a 1–500 character reason. The next
   * reminder pass ends its future doses and reminders; past and logged doses stay, and new logs
   * are refused. Unknown, another owner's or archived pet → `NOT_FOUND`; voided or stale
   * `version` → `CONFLICT` with the current record. There is no un-void.
   */
  void(input: VoidPrescriptionInput): Promise<Prescription>;
}

interface PrescriptionRow {
  id: string;
  pet_id: string;
  status: Prescription['status'];
  provenance: Prescription['provenance'];
  void_reason: string | null;
  voided_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  medication_name: string;
  dose_instructions: string;
  prescriber_name: string | null;
  starts_on: string;
  ends_on: string | null;
  schedule_mode: ScheduleMode;
  time_zone: string;
  follows_owner_zone: number;
  stopped_at: string | null;
  schedule_version: number;
}

const SELECT_PRESCRIPTION = `
  SELECT r.id, r.pet_id, r.status, r.provenance, r.void_reason, r.voided_at, r.version,
         r.created_at, r.updated_at, p.medication_name, p.dose_instructions, p.prescriber_name,
         p.starts_on, p.ends_on, p.schedule_mode, p.time_zone, p.follows_owner_zone,
         p.stopped_at, p.schedule_version
  FROM care_records r
  JOIN prescriptions p ON p.owner_id = r.owner_id AND p.record_id = r.id`;

/** `HH:MM:SS` as stored → `HH:MM` as in the contract. */
const toContractTime = (stored: string) => stored.slice(0, 5);

/** Rows → prescriptions, with their times read in one query (not one per prescription). */
async function toPrescriptions(
  c: SqlConnection,
  ownerId: string,
  rows: PrescriptionRow[],
  now: Date,
): Promise<Prescription[]> {
  if (rows.length === 0) return [];
  const times = await c.all<{ prescription_id: string; local_time: string }>(
    `SELECT prescription_id, local_time FROM prescription_times
     WHERE owner_id = ? AND prescription_id IN (${rows.map(() => '?').join(', ')})
     ORDER BY local_time`,
    [ownerId, ...rows.map((r) => r.id)],
  );
  return rows.map((row) => ({
    id: row.id,
    petId: row.pet_id,
    medicationName: row.medication_name,
    doseInstructions: row.dose_instructions,
    prescriberName: row.prescriber_name,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    scheduleMode: row.schedule_mode,
    dailyTimes: times
      .filter((t) => t.prescription_id === row.id)
      .map((t) => toContractTime(t.local_time)),
    timeZone: row.time_zone,
    followsOwnerZone: row.follows_owner_zone === 1,
    stoppedAt: row.stopped_at,
    lifecycle: prescriptionLifecycle(
      { startsOn: row.starts_on, endsOn: row.ends_on, stoppedAt: row.stopped_at },
      localDate(row.time_zone, now),
    ),
    status: row.status,
    provenance: row.provenance,
    voidReason: row.void_reason,
    voidedAt: row.voided_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

interface PrescriptionFields {
  medicationName: string;
  doseInstructions: string;
  prescriberName: string | null;
  startsOn: string;
  endsOn: string | null;
  scheduleMode: ScheduleMode;
  dailyTimes: string[];
}

/** Applies every field rule; throws one VALIDATION_FAILED listing all failures. */
function normalizePrescription(dto: CreatePrescriptionInput): PrescriptionFields {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | { error: string }): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const startsOn = take<string>('startsOn', checkStartDate(dto.startsOn));
  const fields: PrescriptionFields = {
    medicationName: take('medicationName', normalizeMedicationName(dto.medicationName)),
    doseInstructions: take('doseInstructions', normalizeDoseInstructions(dto.doseInstructions)),
    prescriberName:
      dto.prescriberName === undefined
        ? null
        : take('prescriberName', normalizePrescriberName(dto.prescriberName)),
    startsOn,
    // The end date is compared with the start date, so only once that one is valid.
    endsOn:
      dto.endsOn === undefined || startsOn === undefined
        ? null
        : take('endsOn', checkEndDate(dto.endsOn, startsOn)),
    scheduleMode: dto.scheduleMode,
    dailyTimes: take('dailyTimes', checkDailyTimes(dto.scheduleMode, dto.dailyTimes ?? [])),
  };
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return fields;
}

/** The owner's prescriptions with these IDs (any status), by ID; for the timeline (MR-03). */
export async function readPrescriptions(
  c: SqlConnection,
  ownerId: string,
  ids: string[],
  now: Date,
): Promise<Map<string, Prescription>> {
  if (ids.length === 0) return new Map();
  const rows = await c.all<PrescriptionRow>(
    `${SELECT_PRESCRIPTION} WHERE r.owner_id = ? AND r.id IN (${ids.map(() => '?').join(', ')})`,
    [ownerId, ...ids],
  );
  const prescriptions = await toPrescriptions(c, ownerId, rows, now);
  return new Map(prescriptions.map((p) => [p.id, p]));
}

async function readRows(c: SqlConnection, ownerId: string, id: string): Promise<PrescriptionRow[]> {
  return c.all<PrescriptionRow>(`${SELECT_PRESCRIPTION} WHERE r.owner_id = ? AND r.id = ?`, [
    ownerId,
    id,
  ]);
}

export function createPrescriptionRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): PrescriptionRepository {
  /** The record to change: `NOT_FOUND`, then voided and stale `CONFLICT` with the current record. */
  const readForChange = async (
    c: SqlConnection,
    id: string,
    version: number,
  ): Promise<{ row: PrescriptionRow; current: Prescription }> => {
    const record = await readEditableCareRecord(c, ownerId, id, 'PRESCRIPTION');
    if (!record) throw notFound();
    const [row] = await readRows(c, ownerId, record.id);
    const [current] = await toPrescriptions(c, ownerId, [row!], deps.now());
    if (record.status === 'VOIDED') throw conflict(VOIDED_MESSAGE, current);
    if (record.version !== version) throw conflict(CONFLICT_MESSAGE, current);
    return { row: row!, current: current! };
  };

  return {
    async create(rawInput) {
      const dto = parseCreatePrescriptionInput(rawInput);
      return db.write(
        ['care_records', 'prescriptions', 'prescription_times', 'change_log'],
        async (c) => {
          const pet = await readActivePet(c, ownerId, dto.petId);
          if (!pet) throw notFound();
          const input = normalizePrescription(dto);
          const birth = beforeBirthWarning(pet, input.startsOn);
          if (birth !== null && dto.confirmBeforeBirth !== true) {
            throw confirmationRequired({ startsOn: [birth] });
          }

          const owner = await c.get<{ time_zone: string }>(
            'SELECT time_zone FROM owners WHERE id = ?',
            [ownerId],
          );
          const id = deps.newId();
          const at = deps.now().toISOString();
          await insertCareRecord(c, {
            id,
            ownerId,
            petId: pet.id,
            kind: 'PRESCRIPTION',
            occurrenceDate: input.startsOn,
            at,
          });
          await c.run(
            `INSERT INTO prescriptions (record_id, owner_id, pet_id, medication_name, dose_instructions,
               prescriber_name, starts_on, ends_on, schedule_mode, time_zone, follows_owner_zone)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              id,
              ownerId,
              pet.id,
              input.medicationName,
              input.doseInstructions,
              input.prescriberName,
              input.startsOn,
              input.endsOn,
              input.scheduleMode,
              owner!.time_zone,
            ],
          );
          for (const time of input.dailyTimes) {
            await c.run(
              `INSERT INTO prescription_times (id, owner_id, prescription_id, local_time)
               VALUES (?, ?, ?, ?)`,
              [deps.newId(), ownerId, id, `${time}:00`],
            );
          }
          await recordChange(c, deps, {
            ownerId,
            entityType: 'care_record',
            entityId: id,
            entityVersion: 1,
            action: 'prescription.created',
            fields: [
              'petId',
              'medicationName',
              'doseInstructions',
              ...(input.prescriberName === null ? [] : ['prescriberName']),
              'startsOn',
              ...(input.endsOn === null ? [] : ['endsOn']),
              'scheduleMode',
              ...(input.dailyTimes.length === 0 ? [] : ['dailyTimes']),
            ],
          });
          const [created] = await toPrescriptions(
            c,
            ownerId,
            await readRows(c, ownerId, id),
            deps.now(),
          );
          return created!;
        },
      );
    },

    async get(id) {
      const found = UUID.test(id)
        ? await db.read(async (c) => {
            const [one] = await toPrescriptions(
              c,
              ownerId,
              await readRows(c, ownerId, id),
              deps.now(),
            );
            return one;
          })
        : undefined;
      if (!found) throw notFound();
      return found;
    },

    async listForPet(petId, query = {}) {
      const { limit, cursor, includeVoided } = parseVoidableListQuery(query);
      return db.read(async (c) => {
        const ownedPetId = await readOwnedPetId(c, ownerId, petId);
        if (ownedPetId === undefined) throw notFound();

        let after: { occurrence_date: string; id: string } | undefined;
        if (cursor !== undefined) {
          after = await c.get<{ occurrence_date: string; id: string }>(
            `SELECT occurrence_date, id FROM care_records
             WHERE owner_id = ? AND pet_id = ? AND id = ? AND kind = 'PRESCRIPTION'`,
            [ownerId, ownedPetId, cursor],
          );
          if (!after) throw badCursor();
        }
        // One row per prescription (times are read separately), so LIMIT counts prescriptions.
        const rows = await c.all<PrescriptionRow>(
          `${SELECT_PRESCRIPTION}
           WHERE r.owner_id = ? AND r.pet_id = ? AND (? = 1 OR r.status = 'ACTIVE')
             AND (? IS NULL OR (r.occurrence_date, r.id) < (?, ?))
           ORDER BY r.occurrence_date DESC, r.id DESC
           LIMIT ?`,
          [
            ownerId,
            ownedPetId,
            includeVoided ? 1 : 0,
            after?.id ?? null,
            after?.occurrence_date ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);
        return {
          data: await toPrescriptions(c, ownerId, page, deps.now()),
          nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
        };
      });
    },

    async stop(rawInput) {
      const input = parseStopPrescriptionInput(rawInput);
      return db.write(
        ['care_records', 'prescriptions', 'dose_occurrences', 'change_log'],
        async (c) => {
          if (!UUID.test(input.id)) throw notFound();
          const [row] = await readRows(c, ownerId, input.id);
          if (!row || (await readActivePet(c, ownerId, row.pet_id)) === undefined) {
            throw notFound();
          }
          const now = deps.now();
          const [current] = await toPrescriptions(c, ownerId, [row], now);
          if (row.version !== input.version) throw conflict(CONFLICT_MESSAGE, current);
          if (row.status !== 'ACTIVE' || current!.lifecycle !== 'ACTIVE') {
            throw validationFailed({ id: ['Only a current treatment can be stopped.'] });
          }
          let stoppedAt = now.toISOString();
          if (input.at !== undefined) {
            const resolved = checkStopTime(input.at, row.time_zone, row.starts_on, now);
            if (isRuleError(resolved)) throw validationFailed({ at: [resolved.error] });
            stoppedAt = resolved;
          }

          const at = now.toISOString();
          await c.run(
            `UPDATE prescriptions SET stopped_at = ?, schedule_version = schedule_version + 1
              WHERE owner_id = ? AND record_id = ?`,
            [stoppedAt, ownerId, row.id],
          );
          await c.run(
            `UPDATE care_records SET version = version + 1, updated_at = ?
              WHERE owner_id = ? AND id = ?`,
            [at, ownerId, row.id],
          );
          // Unlogged doses from the stop instant on, past ones included; a logged dose stays.
          await c.run(
            `UPDATE dose_occurrences SET invalidated_at = ?
              WHERE owner_id = ? AND prescription_id = ? AND invalidated_at IS NULL
                AND scheduled_at_utc >= ?
                AND NOT EXISTS (SELECT 1 FROM dose_logs l
                                 WHERE l.owner_id = dose_occurrences.owner_id
                                   AND l.dose_occurrence_id = dose_occurrences.id)`,
            [at, ownerId, row.id, stoppedAt],
          );
          await recordChange(c, deps, {
            ownerId,
            entityType: 'care_record',
            entityId: row.id,
            entityVersion: row.version + 1,
            action: 'prescription.stopped',
            fields: ['stoppedAt', 'scheduleVersion'],
          });
          const [stopped] = await toPrescriptions(
            c,
            ownerId,
            await readRows(c, ownerId, row.id),
            now,
          );
          return stopped!;
        },
      );
    },

    async void(rawInput) {
      const input = parseVoidPrescriptionInput(rawInput);
      return db.write(['care_records', 'change_log'], async (c) => {
        const { row } = await readForChange(c, input.id, input.version);
        const reason = normalizeVoidReason(input.reason);
        if (isRuleError(reason)) throw validationFailed({ reason: [reason.error] });
        const now = deps.now();
        const at = now.toISOString();
        const changed = await voidCareRecord(c, {
          ownerId,
          id: row.id,
          version: row.version,
          reason,
          at,
        });
        if (changed === 0) {
          const [current] = await toPrescriptions(
            c,
            ownerId,
            await readRows(c, ownerId, row.id),
            now,
          );
          throw conflict(CONFLICT_MESSAGE, current);
        }
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: row.id,
          entityVersion: row.version + 1,
          action: 'prescription.voided',
          fields: ['status', 'voidReason'],
        });
        const [voided] = await toPrescriptions(c, ownerId, await readRows(c, ownerId, row.id), now);
        return voided!;
      });
    },

    async hasDailySchedule() {
      const now = deps.now();
      const eligible = await db.read((c) => readEligiblePrescriptions(c, ownerId));
      return eligible.some(
        (p) =>
          prescriptionLifecycle(
            { startsOn: p.startsOn, endsOn: p.endsOn },
            localDate(p.timeZone, now),
          ) !== 'ENDED',
      );
    },
  };
}

/**
 * VC-02 / D-ERD-1: when the owner's zone changes, every prescription that follows it takes the new
 * zone and a new `schedule_version` (`RM-02-RX` rebuilds future doses from it). The daily times
 * stay as entered, and the care record's `version` doesn't change: this is not an owner edit.
 * Runs inside the caller's write, which must include `'prescriptions'` and `'change_log'`.
 */
export async function followOwnerZone(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  timeZone: string,
): Promise<void> {
  const moving = await c.all<{ id: string; version: number }>(
    `SELECT p.record_id AS id, r.version FROM prescriptions p
     JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
     WHERE p.owner_id = ? AND p.follows_owner_zone = 1 AND p.time_zone <> ?
     ORDER BY p.record_id`,
    [ownerId, timeZone],
  );
  for (const row of moving) {
    await c.run(
      `UPDATE prescriptions SET time_zone = ?, schedule_version = schedule_version + 1
       WHERE owner_id = ? AND record_id = ?`,
      [timeZone, ownerId, row.id],
    );
    await recordChange(c, deps, {
      ownerId,
      entityType: 'care_record',
      entityId: row.id,
      entityVersion: row.version,
      action: 'prescription.zone_followed',
      fields: ['timeZone', 'scheduleVersion'],
    });
  }
}

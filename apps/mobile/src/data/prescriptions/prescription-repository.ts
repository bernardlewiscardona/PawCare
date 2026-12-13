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
  resolveLocalTime,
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
  UpdatePrescriptionInput,
  VoidPrescriptionInput,
} from '../types';
import { scheduledInstantsBetween, type DoseSchedule } from '../reminders/dose-generator';
import { readEligiblePrescriptions } from './eligibility';
import {
  parseCreatePrescriptionInput,
  parseStopPrescriptionInput,
  parseUpdatePrescriptionInput,
  parseVoidPrescriptionInput,
} from './prescription-input';

const CONFLICT_MESSAGE =
  'This prescription was changed elsewhere. Review the latest version and try again.';
const VOIDED_MESSAGE = "This prescription was voided and can't be changed.";
const START_AFTER_END = "The start date can't be after the end date.";
const LOGGED_BEFORE = 'A dose was already logged before this date. Choose an earlier start date.';
const LOGGED_AFTER = 'A dose was already logged after this date. Choose a later end date.';
const STOPPED_BEFORE =
  'The treatment was stopped before this date. Choose an earlier start date, or undo the stop.';

export interface PrescriptionRepository {
  /**
   * Records an owner-entered prescription and its daily times in one write. `inventoryItemId`
   * (IN-03-RX) links the supply it is given from: an unknown, another owner's or archived item is
   * `NOT_FOUND`, after the pet. The link implies no dose, unit or stock effect.
   */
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
  /**
   * VC-02-EDIT: corrects a prescription in any lifecycle (Voided excepted) against its `version`.
   * VC-02's field rules run on the merged record. A change to the dates, times or schedule mode
   * bumps `schedule_version`, so the next reminder pass rebuilds future doses; past doses stay as
   * they are. A start or end date that would leave a logged dose outside the course is refused.
   * Nothing changed → the record as it is. Unknown, another owner's or archived pet → `NOT_FOUND`;
   * voided or stale → `CONFLICT` with the current record; a new start before birth needs
   * `confirmBeforeBirth`. `inventoryItemId` (IN-03-RX) changes or (`null`) clears the supply link
   * without touching the schedule; a new item that is unknown, another owner's or archived is
   * `NOT_FOUND` before the version check, and the item already linked stays after its archive.
   */
  update(input: UpdatePrescriptionInput): Promise<Prescription>;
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
  inventory_item_id: string | null;
}

const SELECT_PRESCRIPTION = `
  SELECT r.id, r.pet_id, r.status, r.provenance, r.void_reason, r.voided_at, r.version,
         r.created_at, r.updated_at, p.medication_name, p.dose_instructions, p.prescriber_name,
         p.starts_on, p.ends_on, p.schedule_mode, p.time_zone, p.follows_owner_zone,
         p.stopped_at, p.schedule_version, p.inventory_item_id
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
    inventoryItemId: row.inventory_item_id,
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
  inventoryItemId: string | null;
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
    inventoryItemId: dto.inventoryItemId ?? null,
  };
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return fields;
}

/** Fields whose change bumps `schedule_version` (5 Dec 2026 decision). */
const SCHEDULE_FIELDS = ['startsOn', 'endsOn', 'scheduleMode', 'dailyTimes', 'stoppedAt'];

/**
 * VC-02-EDIT: the record after an update, with VC-02's rules on the merged values (sent over
 * current); throws one VALIDATION_FAILED listing every failure. `fields` lists the changed contract
 * fields in log order.
 */
export function mergePrescriptionUpdate(
  current: Prescription,
  dto: UpdatePrescriptionInput,
): { next: PrescriptionFields; fields: string[]; scheduleChanged: boolean } {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | { error: string }): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const startsOn =
    dto.startsOn === undefined
      ? current.startsOn
      : take<string>('startsOn', checkStartDate(dto.startsOn));
  let endsOn = current.endsOn;
  if (dto.endsOn === null) endsOn = null;
  else if (dto.endsOn !== undefined && startsOn !== undefined) {
    endsOn = take<string>('endsOn', checkEndDate(dto.endsOn, startsOn));
  } else if (dto.endsOn === undefined && startsOn !== undefined && endsOn !== null) {
    if (startsOn > endsOn) errors.startsOn = [START_AFTER_END];
  }
  const scheduleMode = dto.scheduleMode ?? current.scheduleMode;
  let dailyTimes = current.dailyTimes;
  if (dto.dailyTimes !== undefined) {
    dailyTimes = take('dailyTimes', checkDailyTimes(scheduleMode, dto.dailyTimes));
  } else if (scheduleMode !== current.scheduleMode) {
    // Leaving a daily schedule clears its times; joining one needs them.
    dailyTimes =
      scheduleMode === 'FIXED_DAILY'
        ? take('dailyTimes', checkDailyTimes(scheduleMode, current.dailyTimes))
        : [];
  }
  const next: PrescriptionFields = {
    medicationName:
      dto.medicationName === undefined
        ? current.medicationName
        : take('medicationName', normalizeMedicationName(dto.medicationName)),
    doseInstructions:
      dto.doseInstructions === undefined
        ? current.doseInstructions
        : take('doseInstructions', normalizeDoseInstructions(dto.doseInstructions)),
    prescriberName:
      dto.prescriberName === undefined
        ? current.prescriberName
        : dto.prescriberName === null
          ? null
          : take('prescriberName', normalizePrescriberName(dto.prescriberName)),
    startsOn,
    endsOn,
    scheduleMode,
    dailyTimes,
    inventoryItemId:
      dto.inventoryItemId === undefined ? current.inventoryItemId : dto.inventoryItemId,
  };
  if (Object.keys(errors).length > 0) throw validationFailed(errors);

  const fields: string[] = [];
  if (next.medicationName !== current.medicationName) fields.push('medicationName');
  if (next.doseInstructions !== current.doseInstructions) fields.push('doseInstructions');
  if (next.prescriberName !== current.prescriberName) fields.push('prescriberName');
  if (next.startsOn !== current.startsOn) fields.push('startsOn');
  if (next.endsOn !== current.endsOn) fields.push('endsOn');
  if (next.scheduleMode !== current.scheduleMode) fields.push('scheduleMode');
  if (next.dailyTimes.join() !== current.dailyTimes.join()) fields.push('dailyTimes');
  if (next.inventoryItemId !== current.inventoryItemId) fields.push('inventoryItemId');
  // `stoppedAt: null` undoes a Stop; on a prescription that isn't stopped it is no change.
  if (dto.stoppedAt === null && current.stoppedAt !== null) fields.push('stoppedAt');
  return { next, fields, scheduleChanged: fields.some((f) => SCHEDULE_FIELDS.includes(f)) };
}

/**
 * The local dates (in `timeZone`) of the earliest and latest logged doses of a prescription, any
 * validity or schedule version; `null` when none is logged. Dates move with instants in one zone,
 * so the earliest and latest instants give them.
 */
async function readLoggedDoseDates(
  c: SqlConnection,
  ownerId: string,
  prescriptionId: string,
  timeZone: string,
): Promise<{ first: string; last: string } | null> {
  const row = await c.get<{ first: string | null; last: string | null }>(
    `SELECT min(d.scheduled_at_utc) AS first, max(d.scheduled_at_utc) AS last
       FROM dose_occurrences d
       JOIN dose_logs l ON l.owner_id = d.owner_id AND l.dose_occurrence_id = d.id
      WHERE d.owner_id = ? AND d.prescription_id = ?`,
    [ownerId, prescriptionId],
  );
  if (!row || row.first === null || row.last === null) return null;
  return {
    first: localDate(timeZone, new Date(row.first)),
    last: localDate(timeZone, new Date(row.last)),
  };
}

/**
 * VC-02-EDIT: undoing a Stop brings back the doses it cancelled. For each instant `schedule` has in
 * `[stoppedAt, now]` with no valid dose, the unlogged, cancelled row of this prescription at that
 * instant with the highest `schedule_version` is valid again. Nothing is inserted: past doses are
 * never invented (5 Dec 2026), and the reminder pass never touches rows at or before now.
 */
export async function restoreStoppedDoses(
  c: SqlConnection,
  ownerId: string,
  prescriptionId: string,
  schedule: DoseSchedule,
  stoppedAt: string,
  now: string,
): Promise<void> {
  // Doses only ever exist about 14 days ahead of the pass, so a Stop undone months later has
  // nothing to bring back past the last stored one: look no further than it.
  const stored = await c.get<{ last: string | null }>(
    `SELECT max(scheduled_at_utc) AS last FROM dose_occurrences
      WHERE owner_id = ? AND prescription_id = ? AND invalidated_at IS NOT NULL
        AND scheduled_at_utc >= ?`,
    [ownerId, prescriptionId, stoppedAt],
  );
  if (!stored?.last) return;
  const to = stored.last < now ? stored.last : now;
  for (const instant of scheduledInstantsBetween(schedule, stoppedAt, to)) {
    await c.run(
      `UPDATE dose_occurrences SET invalidated_at = NULL
        WHERE id = (
          SELECT d.id FROM dose_occurrences d
           WHERE d.owner_id = ? AND d.prescription_id = ? AND d.scheduled_at_utc = ?
             AND d.invalidated_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM dose_logs l
                              WHERE l.owner_id = d.owner_id AND l.dose_occurrence_id = d.id)
             AND NOT EXISTS (SELECT 1 FROM dose_occurrences v
                              WHERE v.owner_id = d.owner_id AND v.prescription_id = d.prescription_id
                                AND v.scheduled_at_utc = d.scheduled_at_utc
                                AND v.invalidated_at IS NULL)
           ORDER BY d.schedule_version DESC
           LIMIT 1)`,
      [ownerId, prescriptionId, instant],
    );
  }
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

/**
 * IN-03-RX: the supply a prescription may link to. `NOT_FOUND`, naming nothing, unless `itemId` is
 * `keep` (the link already held, kept through a later archive) or one of the owner's items that
 * isn't archived. Any category and any pet links will do.
 */
async function checkLinkableItem(
  c: SqlConnection,
  ownerId: string,
  itemId: string,
  keep: string | null,
): Promise<void> {
  if (itemId === keep) return;
  if (!UUID.test(itemId)) throw notFound();
  const item = await c.get<{ id: string }>(
    'SELECT id FROM inventory_items WHERE owner_id = ? AND id = ? AND archived_at IS NULL',
    [ownerId, itemId],
  );
  if (!item) throw notFound();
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
    now: Date,
  ): Promise<{ row: PrescriptionRow; current: Prescription }> => {
    const record = await readEditableCareRecord(c, ownerId, id, 'PRESCRIPTION');
    if (!record) throw notFound();
    const [row] = await readRows(c, ownerId, record.id);
    const [current] = await toPrescriptions(c, ownerId, [row!], now);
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
          if (dto.inventoryItemId !== undefined) {
            await checkLinkableItem(c, ownerId, dto.inventoryItemId, null);
          }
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
               prescriber_name, starts_on, ends_on, schedule_mode, time_zone, follows_owner_zone,
               inventory_item_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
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
              dto.inventoryItemId ?? null,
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
              ...(dto.inventoryItemId === undefined ? [] : ['inventoryItemId']),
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
        const now = deps.now();
        const { row } = await readForChange(c, input.id, input.version, now);
        const reason = normalizeVoidReason(input.reason);
        if (isRuleError(reason)) throw validationFailed({ reason: [reason.error] });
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

    async update(rawInput) {
      const dto = parseUpdatePrescriptionInput(rawInput);
      return db.write(
        ['care_records', 'prescriptions', 'prescription_times', 'dose_occurrences', 'change_log'],
        async (c) => {
          const now = deps.now();
          if (typeof dto.inventoryItemId === 'string') {
            // Before the version check, as IN-01 checks pets. An unknown record keeps nothing, and
            // readForChange answers NOT_FOUND for it anyway.
            const held = UUID.test(dto.id)
              ? await c.get<{ inventory_item_id: string | null }>(
                  'SELECT inventory_item_id FROM prescriptions WHERE owner_id = ? AND record_id = ?',
                  [ownerId, dto.id],
                )
              : undefined;
            await checkLinkableItem(
              c,
              ownerId,
              dto.inventoryItemId,
              held?.inventory_item_id ?? null,
            );
          }
          const { row, current } = await readForChange(c, dto.id, dto.version, now);
          const merged = mergePrescriptionUpdate(current, dto);
          const { next, fields } = merged;
          let { scheduleChanged } = merged;
          // A stopped prescription keeps the zone its doses were made in (see followOwnerZone);
          // undoing the Stop brings them back in that zone, then follows the owner's zone again.
          let timeZone = row.time_zone;
          if (fields.includes('stoppedAt') && row.follows_owner_zone === 1) {
            const owner = await c.get<{ time_zone: string }>(
              'SELECT time_zone FROM owners WHERE id = ?',
              [ownerId],
            );
            if (owner && owner.time_zone !== row.time_zone) {
              timeZone = owner.time_zone;
              fields.splice(fields.indexOf('stoppedAt') + 1, 0, 'timeZone');
              scheduleChanged = true;
            }
          }

          const logged = await readLoggedDoseDates(c, ownerId, row.id, row.time_zone);
          const errors: FieldErrors = {};
          if (logged && fields.includes('startsOn') && next.startsOn > logged.first) {
            errors.startsOn = [LOGGED_BEFORE];
          }
          if (
            logged &&
            fields.includes('endsOn') &&
            next.endsOn !== null &&
            next.endsOn < logged.last
          ) {
            errors.endsOn = [LOGGED_AFTER];
          }
          // A prescription that stays stopped keeps its start (00:00 in its zone) before the stop.
          const staysStopped = current.stoppedAt !== null && !fields.includes('stoppedAt');
          if (
            staysStopped &&
            fields.includes('startsOn') &&
            resolveLocalTime(next.startsOn, '00:00', row.time_zone).instant > current.stoppedAt!
          ) {
            errors.startsOn = [...(errors.startsOn ?? []), STOPPED_BEFORE];
          }
          if (Object.keys(errors).length > 0) throw validationFailed(errors);

          if (fields.includes('startsOn')) {
            const pet = await readActivePet(c, ownerId, row.pet_id);
            const birth = beforeBirthWarning(pet!, next.startsOn);
            if (birth !== null && dto.confirmBeforeBirth !== true) {
              throw confirmationRequired({ startsOn: [birth] });
            }
          }
          if (fields.length === 0) return current;

          const at = now.toISOString();
          const { changes } = await c.run(
            `UPDATE care_records SET occurrence_date = ?, version = version + 1, updated_at = ?
              WHERE owner_id = ? AND id = ? AND version = ? AND status = 'ACTIVE'`,
            [next.startsOn, at, ownerId, row.id, row.version],
          );
          if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
          await c.run(
            `UPDATE prescriptions SET medication_name = ?, dose_instructions = ?,
               prescriber_name = ?, starts_on = ?, ends_on = ?, schedule_mode = ?,
               stopped_at = ?, time_zone = ?, schedule_version = schedule_version + ?,
               inventory_item_id = ?
              WHERE owner_id = ? AND record_id = ?`,
            [
              next.medicationName,
              next.doseInstructions,
              next.prescriberName,
              next.startsOn,
              next.endsOn,
              next.scheduleMode,
              staysStopped ? current.stoppedAt : null,
              timeZone,
              scheduleChanged ? 1 : 0,
              next.inventoryItemId,
              ownerId,
              row.id,
            ],
          );
          if (fields.includes('dailyTimes')) {
            for (const time of current.dailyTimes.filter((t) => !next.dailyTimes.includes(t))) {
              await c.run(
                `DELETE FROM prescription_times
                  WHERE owner_id = ? AND prescription_id = ? AND local_time = ?`,
                [ownerId, row.id, `${time}:00`],
              );
            }
            for (const time of next.dailyTimes.filter((t) => !current.dailyTimes.includes(t))) {
              await c.run(
                `INSERT INTO prescription_times (id, owner_id, prescription_id, local_time)
                 VALUES (?, ?, ?, ?)`,
                [deps.newId(), ownerId, row.id, `${time}:00`],
              );
            }
          }
          if (fields.includes('stoppedAt') && next.scheduleMode === 'FIXED_DAILY') {
            await restoreStoppedDoses(
              c,
              ownerId,
              row.id,
              { timeZone: row.time_zone, ...next },
              current.stoppedAt!,
              at,
            );
          }
          await recordChange(c, deps, {
            ownerId,
            entityType: 'care_record',
            entityId: row.id,
            entityVersion: row.version + 1,
            action: 'prescription.updated',
            fields: scheduleChanged ? [...fields, 'scheduleVersion'] : fields,
          });
          const [updated] = await toPrescriptions(
            c,
            ownerId,
            await readRows(c, ownerId, row.id),
            now,
          );
          return updated!;
        },
      );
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
 * A stopped prescription keeps its zone, the one its doses were made in, so undoing the Stop
 * (VC-02-EDIT) can bring them back; the undo then moves it to the owner's zone.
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
       AND p.stopped_at IS NULL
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

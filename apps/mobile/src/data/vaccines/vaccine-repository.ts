import {
  checkNextDueDate,
  checkVaccinationDate,
  isRuleError,
  normalizeBatchLabel,
  normalizeProviderName,
  normalizeVaccineName,
  normalizeVoidReason,
  type FieldErrors,
} from '@pawcare/core';
import {
  beforeBirthWarning,
  insertCareRecord,
  ownerToday,
  readActivePet,
  readEditableCareRecord,
  readOwnedPetId,
  voidCareRecord,
  type ActivePet,
  type EditableCareRecord,
} from '../care-records/care-record';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { confirmationRequired, conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor, parseVoidableListQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type {
  CreateVaccinationInput,
  OpenDueItem,
  UpdateVaccinationInput,
  Vaccination,
  VaccinationPage,
  VoidVaccinationInput,
} from '../types';
import {
  parseCreateVaccinationInput,
  parseUpdateVaccinationInput,
  parseVoidVaccinationInput,
} from './vaccine-input';

export interface VaccineRepository {
  /** Records an owner-entered vaccination (and its due item) in one write. */
  create(input: CreateVaccinationInput): Promise<Vaccination>;
  /** Any status, archived pets included. Unknown or another owner's → `NOT_FOUND`. */
  get(id: string): Promise<Vaccination>;
  /**
   * Corrects an ACTIVE vaccination (VC-01-EDIT). A field not sent keeps its value; `null` clears
   * provider, batch or next due date (deleting its due row). Errors in order: shape → `NOT_FOUND`
   * (also for an archived pet's record) → voided or stale `version` → `CONFLICT` with
   * `details.current` → field rules → a due date a later vaccine closed can't change →
   * `CONFIRMATION_REQUIRED` (same-day name when name or date changes, before birth when the date
   * changes). Nothing changed → the record as it is.
   */
  update(input: UpdateVaccinationInput): Promise<Vaccination>;
  /**
   * Voids an ACTIVE vaccination with a 1–500 character reason (VC-01-EDIT), reopening the due date
   * it closed in the same write. Its own due date leaves Care Due and reminders; a later vaccine's
   * closure of it stays. Errors in order: shape → `NOT_FOUND` (also for an archived pet's record)
   * → voided or stale `version` → `CONFLICT` with `details.current` → reason. Can't be undone.
   */
  void(input: VoidVaccinationInput): Promise<Vaccination>;
  /**
   * A pet's vaccinations, newest administration first, ID as tiebreak; archived pets too. Voided
   * ones only with `includeVoided: true` (VC-01-EDIT).
   */
  listForPet(
    petId: string,
    query?: { limit?: number; cursor?: string; includeVoided?: boolean },
  ): Promise<VaccinationPage>;
  /**
   * Open due dates of a pet's ACTIVE vaccinations, by due date then ID; archived pets too. Unknown
   * or another owner's pet → `NOT_FOUND`.
   */
  listOpenDueItems(petId: string): Promise<OpenDueItem[]>;
}

interface VaccinationRow {
  id: string;
  pet_id: string;
  status: Vaccination['status'];
  provenance: Vaccination['provenance'];
  void_reason: string | null;
  voided_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  vaccine_name: string;
  administered_on: string;
  provider_name: string | null;
  batch_label: string | null;
  due_id: string | null;
  due_on: string | null;
  fulfilled_by: string | null;
  fulfills_id: string | null;
  fulfills_source: string | null;
  fulfills_due_on: string | null;
}

const SELECT_VACCINATION = `
  SELECT r.id, r.pet_id, r.status, r.provenance, r.void_reason, r.voided_at, r.version,
         r.created_at, r.updated_at, v.vaccine_name, v.administered_on, v.provider_name,
         v.batch_label, d.id AS due_id, d.due_on, d.fulfilled_by_vaccination_id AS fulfilled_by,
         f.id AS fulfills_id, f.vaccination_id AS fulfills_source, f.due_on AS fulfills_due_on
  FROM care_records r
  JOIN vaccinations v ON v.owner_id = r.owner_id AND v.record_id = r.id
  LEFT JOIN vaccine_due_items d ON d.owner_id = v.owner_id AND d.pet_id = v.pet_id
    AND d.vaccination_id = v.record_id
  LEFT JOIN vaccine_due_items f ON f.owner_id = v.owner_id AND f.pet_id = v.pet_id
    AND f.fulfilled_by_vaccination_id = v.record_id`;

/** `today` is the owner's local date: a due date before it is Overdue (derived, never stored). */
function toVaccination(row: VaccinationRow, today: string): Vaccination {
  return {
    id: row.id,
    petId: row.pet_id,
    vaccineName: row.vaccine_name,
    administeredOn: row.administered_on,
    providerName: row.provider_name,
    batchLabel: row.batch_label,
    nextDue:
      row.due_id === null || row.due_on === null
        ? null
        : {
            id: row.due_id,
            dueOn: row.due_on,
            // A voided vaccine's due date is history: never Overdue.
            overdue: row.status === 'ACTIVE' && row.fulfilled_by === null && row.due_on < today,
            fulfilledByVaccinationId: row.fulfilled_by,
          },
    fulfills:
      row.fulfills_id === null || row.fulfills_source === null || row.fulfills_due_on === null
        ? null
        : {
            dueItemId: row.fulfills_id,
            vaccinationId: row.fulfills_source,
            dueOn: row.fulfills_due_on,
          },
    status: row.status,
    provenance: row.provenance,
    voidReason: row.void_reason,
    voidedAt: row.voided_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface VaccinationFields {
  vaccineName: string;
  administeredOn: string;
  providerName: string | null;
  batchLabel: string | null;
  nextDueOn: string | null;
}

/** Applies every field rule; throws one VALIDATION_FAILED listing all failures. */
function normalizeVaccination(dto: CreateVaccinationInput, today: string): VaccinationFields {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | { error: string }): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const administeredOn = take<string>(
    'administeredOn',
    checkVaccinationDate(dto.administeredOn, today),
  );
  const fields: VaccinationFields = {
    vaccineName: take('vaccineName', normalizeVaccineName(dto.vaccineName)),
    administeredOn,
    providerName:
      dto.providerName === undefined
        ? null
        : take('providerName', normalizeProviderName(dto.providerName)),
    batchLabel:
      dto.batchLabel === undefined ? null : take('batchLabel', normalizeBatchLabel(dto.batchLabel)),
    // The due date is compared with the administration date, so only once that one is valid.
    nextDueOn:
      dto.nextDueOn === undefined || administeredOn === undefined
        ? null
        : take('nextDueOn', checkNextDueDate(dto.nextDueOn, administeredOn)),
  };
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return fields;
}

/**
 * The update merged over the current record, with every field rule applied to what was sent (the
 * future-date rule only when the date changes; the due-date rule when either date changes), and
 * the names of the fields that changed. Throws one VALIDATION_FAILED listing all failures.
 */
function mergeVaccinationUpdate(
  current: Vaccination,
  dto: UpdateVaccinationInput,
  today: string,
): { next: VaccinationFields; fields: string[] } {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | { error: string }): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const optional = (
    field: string,
    sent: string | null | undefined,
    was: string | null,
    rule: (value: string) => string | null | { error: string },
  ) => (sent === undefined ? was : sent === null ? null : take<string | null>(field, rule(sent)));

  const currentDue = current.nextDue?.dueOn ?? null;
  const administeredOn =
    dto.administeredOn === undefined || dto.administeredOn === current.administeredOn
      ? current.administeredOn
      : take<string>('administeredOn', checkVaccinationDate(dto.administeredOn, today));
  const dueSent = dto.nextDueOn !== undefined;
  const due = dueSent ? (dto.nextDueOn ?? null) : currentDue;
  let nextDueOn = due;
  if (due !== null && administeredOn !== undefined) {
    if (dueSent || administeredOn !== current.administeredOn) {
      const checked = checkNextDueDate(due, administeredOn);
      if (isRuleError(checked)) errors[dueSent ? 'nextDueOn' : 'administeredOn'] = [checked.error];
      else nextDueOn = checked;
    }
  }
  const next: VaccinationFields = {
    vaccineName:
      dto.vaccineName === undefined
        ? current.vaccineName
        : take<string>('vaccineName', normalizeVaccineName(dto.vaccineName)),
    administeredOn,
    providerName: optional(
      'providerName',
      dto.providerName,
      current.providerName,
      normalizeProviderName,
    ),
    batchLabel: optional('batchLabel', dto.batchLabel, current.batchLabel, normalizeBatchLabel),
    nextDueOn,
  };
  if (Object.keys(errors).length > 0) throw validationFailed(errors);

  const was: VaccinationFields = {
    vaccineName: current.vaccineName,
    administeredOn: current.administeredOn,
    providerName: current.providerName,
    batchLabel: current.batchLabel,
    nextDueOn: currentDue,
  };
  const fields = (Object.keys(next) as (keyof VaccinationFields)[]).filter(
    (key) => next[key] !== was[key],
  );
  return { next, fields };
}

const ALREADY_CLOSED = 'This due date is already closed. Choose another one.';
const CLOSED_DUE = 'A later vaccine closed this due date. Change that vaccine first.';
const OWN_DUE = "A vaccine can't close its own due date.";
const LOOP = "These vaccines would close each other's due dates. Choose another one.";
const CLOSES_LATER =
  'This vaccine closes the due date of a vaccine given later. Change the date or which due date it closes.';
const CLOSED_BY_EARLIER =
  "A later vaccine closed this vaccine's due date. Choose a date on or before it.";
const CONFLICT_MESSAGE =
  'This vaccine was changed elsewhere. Review the latest version and try again.';
const VOIDED_MESSAGE = "This vaccine was voided and can't be changed.";
const NOT_BEFORE = 'Choose a due date from a vaccine given on or before this one.';

/**
 * The due item a new vaccination closes. Another pet's, another owner's, unknown, or one whose
 * source record isn't ACTIVE → `NOT_FOUND`; already closed, or its source given after the new
 * administration → `VALIDATION_FAILED` on `fulfillsDueItemId`.
 */
async function checkFulfilledItem(
  c: SqlConnection,
  ownerId: string,
  petId: string,
  itemId: string,
  administeredOn: string,
): Promise<{ itemId: string; sourceId: string; sourceVersion: number }> {
  const item = await c.get<{
    fulfilled_by: string | null;
    source_id: string;
    source_version: number;
    source_administered_on: string;
  }>(
    `SELECT d.fulfilled_by_vaccination_id AS fulfilled_by, d.vaccination_id AS source_id,
            r.version AS source_version, v.administered_on AS source_administered_on
     FROM vaccine_due_items d
     JOIN vaccinations v ON v.owner_id = d.owner_id AND v.record_id = d.vaccination_id
     JOIN care_records r ON r.owner_id = v.owner_id AND r.id = v.record_id
     WHERE d.owner_id = ? AND d.pet_id = ? AND d.id = ? AND r.status = 'ACTIVE'`,
    [ownerId, petId, itemId],
  );
  if (!item) throw notFound();
  if (item.fulfilled_by !== null) throw validationFailed({ fulfillsDueItemId: [ALREADY_CLOSED] });
  if (item.source_administered_on > administeredOn) {
    throw validationFailed({ fulfillsDueItemId: [NOT_BEFORE] });
  }
  return { itemId, sourceId: item.source_id, sourceVersion: item.source_version };
}

/**
 * "Save anyway?" warnings, once every field is valid: a vaccine with the same name (ignoring case
 * and surrounding spaces) already recorded for this pet on this date, and a date before birth.
 * Each is dropped when its flag is set, or not asked for (`check`, for an update); any left are
 * thrown together. `excludeId` is the record being corrected, never its own duplicate.
 */
async function checkWarnings(
  c: SqlConnection,
  ownerId: string,
  pet: ActivePet,
  input: Pick<VaccinationFields, 'vaccineName' | 'administeredOn'>,
  dto: { confirmSimilar?: boolean; confirmBeforeBirth?: boolean },
  check: { similar: boolean; birth: boolean; excludeId?: string } = { similar: true, birth: true },
): Promise<void> {
  const warnings: FieldErrors = {};
  if (check.similar && dto.confirmSimilar !== true) {
    const sameDay = await c.all<{ vaccine_name: string }>(
      `SELECT v.vaccine_name FROM vaccinations v
       JOIN care_records r ON r.owner_id = v.owner_id AND r.id = v.record_id
       WHERE v.owner_id = ? AND v.pet_id = ? AND v.administered_on = ? AND r.status = 'ACTIVE'
         AND r.id IS NOT ?`,
      [ownerId, pet.id, input.administeredOn, check.excludeId ?? null],
    );
    const key = input.vaccineName.trim().toLowerCase();
    if (sameDay.some((row) => row.vaccine_name.trim().toLowerCase() === key)) {
      warnings.vaccineName = [
        `You already recorded ${input.vaccineName} for ${pet.name} on this date. Save anyway?`,
      ];
    }
  }
  const birth = check.birth ? beforeBirthWarning(pet, input.administeredOn) : null;
  if (birth !== null && dto.confirmBeforeBirth !== true) warnings.administeredOn = [birth];
  if (Object.keys(warnings).length > 0) throw confirmationRequired(warnings);
}

/**
 * The owner's vaccinations with these IDs (any status), by ID; for the timeline (MR-03). `today`
 * is the owner's local date, as in `get`.
 */
export async function readVaccinations(
  c: SqlConnection,
  ownerId: string,
  ids: string[],
  today: string,
): Promise<Map<string, Vaccination>> {
  if (ids.length === 0) return new Map();
  const rows = await c.all<VaccinationRow>(
    `${SELECT_VACCINATION} WHERE r.owner_id = ? AND r.id IN (${ids.map(() => '?').join(', ')})`,
    [ownerId, ...ids],
  );
  return new Map(rows.map((row) => [row.id, toVaccination(row, today)]));
}

/**
 * True when `sourceId` already closes `vaccinationId`'s due date, directly or through a chain of
 * vaccines (each closes at most one due date), so `vaccinationId` closing `sourceId`'s due date
 * would make a loop. Possible only between vaccines given on the same day.
 */
async function closesThroughChain(
  c: SqlConnection,
  ownerId: string,
  sourceId: string,
  vaccinationId: string,
): Promise<boolean> {
  const seen = new Set<string>();
  let at: string | undefined = sourceId;
  while (at !== undefined && !seen.has(at)) {
    if (at === vaccinationId) return true;
    seen.add(at);
    const closed: { source_id: string } | undefined = await c.get<{ source_id: string }>(
      `SELECT vaccination_id AS source_id FROM vaccine_due_items
       WHERE owner_id = ? AND fulfilled_by_vaccination_id = ?`,
      [ownerId, at],
    );
    at = closed?.source_id;
  }
  return false;
}

/**
 * Reopens the due date this vaccination closed, if any: clears the link, bumps the due row, and
 * logs `vaccination.due_reopened` on the due date's source record.
 */
async function reopenClosedBy(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  vaccinationId: string,
  at: string,
): Promise<void> {
  const closed = await c.get<{ id: string; source_id: string; source_version: number }>(
    `SELECT d.id, d.vaccination_id AS source_id, r.version AS source_version
     FROM vaccine_due_items d
     JOIN care_records r ON r.owner_id = d.owner_id AND r.id = d.vaccination_id
     WHERE d.owner_id = ? AND d.fulfilled_by_vaccination_id = ?`,
    [ownerId, vaccinationId],
  );
  if (!closed) return;
  await c.run(
    `UPDATE vaccine_due_items
     SET fulfilled_by_vaccination_id = NULL, version = version + 1, updated_at = ?
     WHERE owner_id = ? AND id = ?`,
    [at, ownerId, closed.id],
  );
  await recordChange(c, deps, {
    ownerId,
    entityType: 'care_record',
    entityId: closed.source_id,
    entityVersion: closed.source_version,
    action: 'vaccination.due_reopened',
    fields: ['nextDue'],
  });
}

async function readVaccination(c: SqlConnection, ownerId: string, id: string) {
  return c.get<VaccinationRow>(`${SELECT_VACCINATION} WHERE r.owner_id = ? AND r.id = ?`, [
    ownerId,
    id,
  ]);
}

export function createVaccineRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): VaccineRepository {
  const readCurrent = async (c: SqlConnection, id: string) =>
    toVaccination((await readVaccination(c, ownerId, id))!, await ownerToday(c, ownerId, deps));

  /** The record to change: `NOT_FOUND` (archived pet too), then voided or stale → `CONFLICT`. */
  const readForChange = async (
    c: SqlConnection,
    id: string,
    version: number,
  ): Promise<{ record: EditableCareRecord; current: Vaccination }> => {
    const record = await readEditableCareRecord(c, ownerId, id, 'VACCINE');
    if (!record) throw notFound();
    const current = await readCurrent(c, record.id);
    if (record.status === 'VOIDED') throw conflict(VOIDED_MESSAGE, current);
    if (record.version !== version) throw conflict(CONFLICT_MESSAGE, current);
    return { record, current };
  };

  return {
    async create(rawInput) {
      const dto = parseCreateVaccinationInput(rawInput);
      return db.write(
        ['care_records', 'vaccinations', 'vaccine_due_items', 'change_log'],
        async (c) => {
          const pet = await readActivePet(c, ownerId, dto.petId);
          if (!pet) throw notFound();
          const today = await ownerToday(c, ownerId, deps);
          const input = normalizeVaccination(dto, today);
          const closing =
            dto.fulfillsDueItemId === undefined
              ? undefined
              : await checkFulfilledItem(
                  c,
                  ownerId,
                  pet.id,
                  dto.fulfillsDueItemId,
                  input.administeredOn,
                );
          await checkWarnings(c, ownerId, pet, input, dto);

          const id = deps.newId();
          const at = deps.now().toISOString();
          await insertCareRecord(c, {
            id,
            ownerId,
            petId: pet.id,
            kind: 'VACCINE',
            occurrenceDate: input.administeredOn,
            at,
          });
          await c.run(
            `INSERT INTO vaccinations (record_id, owner_id, pet_id, vaccine_name, administered_on, provider_name, batch_label)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              ownerId,
              pet.id,
              input.vaccineName,
              input.administeredOn,
              input.providerName,
              input.batchLabel,
            ],
          );
          if (input.nextDueOn !== null) {
            await c.run(
              `INSERT INTO vaccine_due_items (id, owner_id, pet_id, vaccination_id, due_on, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [deps.newId(), ownerId, pet.id, id, input.nextDueOn, at, at],
            );
          }
          if (closing !== undefined) {
            const closed = await c.run(
              `UPDATE vaccine_due_items
               SET fulfilled_by_vaccination_id = ?, version = version + 1, updated_at = ?
               WHERE owner_id = ? AND pet_id = ? AND id = ? AND fulfilled_by_vaccination_id IS NULL`,
              [id, at, ownerId, pet.id, closing.itemId],
            );
            // Rolls the whole write back if the item changed since it was checked.
            if (closed.changes !== 1) throw notFound();
          }
          await recordChange(c, deps, {
            ownerId,
            entityType: 'care_record',
            entityId: id,
            entityVersion: 1,
            action: 'vaccination.created',
            fields: [
              'petId',
              'vaccineName',
              'administeredOn',
              ...(input.providerName === null ? [] : ['providerName']),
              ...(input.batchLabel === null ? [] : ['batchLabel']),
              ...(input.nextDueOn === null ? [] : ['nextDueOn']),
              ...(closing === undefined ? [] : ['fulfillsDueItemId']),
            ],
          });
          if (closing !== undefined) {
            await recordChange(c, deps, {
              ownerId,
              entityType: 'care_record',
              entityId: closing.sourceId,
              entityVersion: closing.sourceVersion,
              action: 'vaccination.due_fulfilled',
              fields: ['nextDue'],
            });
          }
          return toVaccination((await readVaccination(c, ownerId, id))!, today);
        },
      );
    },

    async update(rawInput) {
      const dto = parseUpdateVaccinationInput(rawInput);
      return db.write(
        ['care_records', 'vaccinations', 'vaccine_due_items', 'change_log'],
        async (c) => {
          const { record, current } = await readForChange(c, dto.id, dto.version);
          const today = await ownerToday(c, ownerId, deps);
          const { next, fields } = mergeVaccinationUpdate(current, dto, today);
          const due = current.nextDue;
          if (
            fields.includes('nextDueOn') &&
            due !== null &&
            due.fulfilledByVaccinationId !== null
          ) {
            throw validationFailed({ nextDueOn: [CLOSED_DUE] });
          }
          const dateChanged = fields.includes('administeredOn');
          const closingNow = current.fulfills?.dueItemId ?? null;
          const closureChanged =
            dto.fulfillsDueItemId !== undefined && dto.fulfillsDueItemId !== closingNow;
          if (closureChanged) fields.push('fulfillsDueItemId');
          const administeredOnOf = async (vaccinationId: string) =>
            (await c.get<{ administered_on: string }>(
              'SELECT administered_on FROM vaccinations WHERE owner_id = ? AND record_id = ?',
              [ownerId, vaccinationId],
            ))!.administered_on;

          let closing: Awaited<ReturnType<typeof checkFulfilledItem>> | undefined;
          if (closureChanged && typeof dto.fulfillsDueItemId === 'string') {
            if (dto.fulfillsDueItemId === due?.id) {
              throw validationFailed({ fulfillsDueItemId: [OWN_DUE] });
            }
            closing = await checkFulfilledItem(
              c,
              ownerId,
              record.pet_id,
              dto.fulfillsDueItemId,
              next.administeredOn,
            );
            if (await closesThroughChain(c, ownerId, closing.sourceId, record.id)) {
              throw validationFailed({ fulfillsDueItemId: [LOOP] });
            }
          } else if (!closureChanged && current.fulfills !== null && dateChanged) {
            if ((await administeredOnOf(current.fulfills.vaccinationId)) > next.administeredOn) {
              throw validationFailed({ administeredOn: [CLOSES_LATER] });
            }
          }
          if (dateChanged && due !== null && due.fulfilledByVaccinationId !== null) {
            if ((await administeredOnOf(due.fulfilledByVaccinationId)) < next.administeredOn) {
              throw validationFailed({ administeredOn: [CLOSED_BY_EARLIER] });
            }
          }
          const pet = (await readActivePet(c, ownerId, record.pet_id))!;
          await checkWarnings(c, ownerId, pet, next, dto, {
            similar: dateChanged || fields.includes('vaccineName'),
            birth: dateChanged,
            excludeId: record.id,
          });
          if (fields.length === 0) return current;

          const at = deps.now().toISOString();
          const { changes } = await c.run(
            `UPDATE care_records SET occurrence_date = ?, version = version + 1, updated_at = ?
             WHERE owner_id = ? AND id = ? AND version = ? AND status = 'ACTIVE'`,
            [next.administeredOn, at, ownerId, record.id, dto.version],
          );
          if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
          await c.run(
            `UPDATE vaccinations
             SET vaccine_name = ?, administered_on = ?, provider_name = ?, batch_label = ?
             WHERE owner_id = ? AND record_id = ?`,
            [
              next.vaccineName,
              next.administeredOn,
              next.providerName,
              next.batchLabel,
              ownerId,
              record.id,
            ],
          );
          if (fields.includes('nextDueOn')) {
            if (due === null) {
              await c.run(
                `INSERT INTO vaccine_due_items (id, owner_id, pet_id, vaccination_id, due_on, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [deps.newId(), ownerId, record.pet_id, record.id, next.nextDueOn, at, at],
              );
            } else if (next.nextDueOn === null) {
              await c.run('DELETE FROM vaccine_due_items WHERE owner_id = ? AND id = ?', [
                ownerId,
                due.id,
              ]);
            } else {
              await c.run(
                `UPDATE vaccine_due_items SET due_on = ?, version = version + 1, updated_at = ?
                 WHERE owner_id = ? AND id = ?`,
                [next.nextDueOn, at, ownerId, due.id],
              );
            }
          }
          if (closureChanged) {
            // Clear the old link first: one vaccine closes at most one due date.
            await reopenClosedBy(c, deps, ownerId, record.id, at);
            if (closing !== undefined) {
              const closed = await c.run(
                `UPDATE vaccine_due_items
                 SET fulfilled_by_vaccination_id = ?, version = version + 1, updated_at = ?
                 WHERE owner_id = ? AND pet_id = ? AND id = ? AND fulfilled_by_vaccination_id IS NULL`,
                [record.id, at, ownerId, record.pet_id, closing.itemId],
              );
              if (closed.changes !== 1) throw notFound();
              await recordChange(c, deps, {
                ownerId,
                entityType: 'care_record',
                entityId: closing.sourceId,
                entityVersion: closing.sourceVersion,
                action: 'vaccination.due_fulfilled',
                fields: ['nextDue'],
              });
            }
          }
          await recordChange(c, deps, {
            ownerId,
            entityType: 'care_record',
            entityId: record.id,
            entityVersion: record.version + 1,
            action: 'vaccination.updated',
            fields,
          });
          return readCurrent(c, record.id);
        },
      );
    },

    async void(rawInput) {
      const dto = parseVoidVaccinationInput(rawInput);
      return db.write(['care_records', 'vaccine_due_items', 'change_log'], async (c) => {
        const { record, current } = await readForChange(c, dto.id, dto.version);
        const reason = normalizeVoidReason(dto.reason);
        if (isRuleError(reason)) throw validationFailed({ reason: [reason.error] });

        const at = deps.now().toISOString();
        const changes = await voidCareRecord(c, {
          ownerId,
          id: record.id,
          version: dto.version,
          reason,
          at,
        });
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
        await reopenClosedBy(c, deps, ownerId, record.id, at);
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: record.id,
          entityVersion: record.version + 1,
          action: 'vaccination.voided',
          fields: ['status', 'voidReason'],
        });
        return readCurrent(c, record.id);
      });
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
             WHERE owner_id = ? AND pet_id = ? AND id = ? AND kind = 'VACCINE'`,
            [ownerId, ownedPetId, cursor],
          );
          if (!after) throw badCursor();
        }
        const rows = await c.all<VaccinationRow>(
          `${SELECT_VACCINATION}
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
        const today = await ownerToday(c, ownerId, deps);
        const page = rows.slice(0, limit);
        return {
          data: page.map((row) => toVaccination(row, today)),
          nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        };
      });
    },

    async listOpenDueItems(petId) {
      return db.read(async (c) => {
        const ownedPetId = await readOwnedPetId(c, ownerId, petId);
        if (ownedPetId === undefined) throw notFound();
        const today = await ownerToday(c, ownerId, deps);
        const rows = await c.all<{
          id: string;
          vaccination_id: string;
          vaccine_name: string;
          administered_on: string;
          due_on: string;
        }>(
          `SELECT d.id, d.vaccination_id, v.vaccine_name, v.administered_on, d.due_on
           FROM vaccine_due_items d
           JOIN vaccinations v ON v.owner_id = d.owner_id AND v.record_id = d.vaccination_id
           JOIN care_records r ON r.owner_id = v.owner_id AND r.id = v.record_id
           WHERE d.owner_id = ? AND d.pet_id = ? AND d.fulfilled_by_vaccination_id IS NULL
             AND r.status = 'ACTIVE'
           ORDER BY d.due_on, d.id`,
          [ownerId, ownedPetId],
        );
        return rows.map((row) => ({
          id: row.id,
          vaccinationId: row.vaccination_id,
          vaccineName: row.vaccine_name,
          administeredOn: row.administered_on,
          dueOn: row.due_on,
          overdue: row.due_on < today,
        }));
      });
    },

    async get(id) {
      const found = UUID.test(id)
        ? await db.read(async (c) => {
            const row = await readVaccination(c, ownerId, id);
            return row && toVaccination(row, await ownerToday(c, ownerId, deps));
          })
        : undefined;
      if (!found) throw notFound();
      return found;
    },
  };
}

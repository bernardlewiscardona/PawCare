import {
  ErrorCode,
  checkMedicalEventDate,
  isRuleError,
  normalizeMedicalNotes,
  normalizeMedicalTitle,
  normalizeProviderName,
  normalizeVoidReason,
  type FieldErrors,
  type RuleError,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { DataError, confirmationRequired, conflict, notFound, validationFailed } from '../errors';
import {
  beforeBirthWarning,
  insertCareRecord,
  ownerToday,
  readActivePet,
  readEditableCareRecord,
  readOwnedPetId,
  voidCareRecord,
  type EditableCareRecord,
} from '../care-records/care-record';
import { UUID, badCursor, parsePageQuery } from '../paging';
import { INVALID } from '../shape';
import type { SqlConnection } from '../sql';
import type {
  CreateMedicalEventInput,
  MedicalEvent,
  MedicalEventPage,
  UpdateMedicalEventInput,
  VoidMedicalEventInput,
} from '../types';
import {
  parseCreateMedicalEventInput,
  parseUpdateMedicalEventInput,
  parseVoidMedicalEventInput,
} from './medical-input';

export interface MedicalRepository {
  /**
   * Records an owner-entered medical event: parent, subtype and change log in one write. An
   * optional `appointmentId` (AP-05) links it to a Completed visit of the same pet, any event type;
   * after the pet check, an unknown or another owner's visit is `NOT_FOUND`, another pet's or one
   * not Completed is `VALIDATION_FAILED` on `appointmentId`. The link can't change later.
   */
  create(input: CreateMedicalEventInput): Promise<MedicalEvent>;
  /**
   * Corrects an ACTIVE event (MR-04). A field not sent keeps its value; `null` clears notes or
   * provider. Errors in order: shape → `NOT_FOUND` (also for an archived pet's record) → voided or
   * stale `version` → `CONFLICT` with `details.current` → field rules → `CONFIRMATION_REQUIRED`.
   * The date rules run only when the date changes. Nothing changed → the record as it is.
   */
  update(input: UpdateMedicalEventInput): Promise<MedicalEvent>;
  /**
   * Voids an ACTIVE event with a 1–500 character reason (MR-04). It leaves active lists and stays
   * readable through `get` and `includeVoided`. Same error order as `update`; voiding can't be undone.
   */
  void(input: VoidMedicalEventInput): Promise<MedicalEvent>;
  /** Any status, archived pets included. Unknown or another owner's → `NOT_FOUND`. */
  get(id: string): Promise<MedicalEvent>;
  /**
   * A pet's medical events, newest date first, ID as tiebreak; archived pets included. Voided
   * events only with `includeVoided: true` (MR-04). The health timeline (MR-03) lists every kind.
   */
  listForPet(
    petId: string,
    query?: { limit?: number; cursor?: string; includeVoided?: boolean },
  ): Promise<MedicalEventPage>;
}

interface MedicalRow {
  id: string;
  pet_id: string;
  occurrence_date: string;
  status: MedicalEvent['status'];
  provenance: MedicalEvent['provenance'];
  void_reason: string | null;
  voided_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  event_type: MedicalEvent['eventType'];
  title: string;
  notes: string | null;
  provider_name: string | null;
  appointment_id: string | null;
}

const SELECT_MEDICAL = `
  SELECT r.id, r.pet_id, r.occurrence_date, r.status, r.provenance, r.void_reason, r.voided_at,
         r.version, r.created_at, r.updated_at, m.event_type, m.title, m.notes, m.provider_name,
         m.appointment_id
  FROM care_records r
  JOIN medical_events m ON m.owner_id = r.owner_id AND m.record_id = r.id`;

function toMedicalEvent(row: MedicalRow): MedicalEvent {
  return {
    id: row.id,
    petId: row.pet_id,
    eventType: row.event_type,
    title: row.title,
    occurrenceDate: row.occurrence_date,
    notes: row.notes,
    providerName: row.provider_name,
    appointmentId: row.appointment_id,
    status: row.status,
    provenance: row.provenance,
    voidReason: row.void_reason,
    voidedAt: row.voided_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const CONFLICT_MESSAGE =
  'This medical event was changed elsewhere. Review the latest version and try again.';
const VOIDED_MESSAGE = "This medical event was voided and can't be changed.";
const BAD_LINK = 'Choose a completed visit for this pet.';

/**
 * AP-05: a link must name a Completed visit of the same pet. An unknown, malformed or another
 * owner's visit is `NOT_FOUND`, so nothing about it leaks.
 */
async function checkVisitLink(
  c: SqlConnection,
  ownerId: string,
  petId: string,
  appointmentId: string,
): Promise<void> {
  if (!UUID.test(appointmentId)) throw notFound();
  const visit = await c.get<{ pet_id: string; status: string }>(
    'SELECT pet_id, status FROM appointments WHERE owner_id = ? AND record_id = ?',
    [ownerId, appointmentId],
  );
  if (!visit) throw notFound();
  if (visit.pet_id !== petId || visit.status !== 'COMPLETED') {
    throw validationFailed({ appointmentId: [BAD_LINK] });
  }
}

interface MedicalFields {
  title: string;
  occurrenceDate: string;
  notes: string | null;
  providerName: string | null;
}

/** The owner's medical events with these IDs (any status), by ID; for the timeline (MR-03). */
export async function readMedicalEvents(
  c: SqlConnection,
  ownerId: string,
  ids: string[],
): Promise<Map<string, MedicalEvent>> {
  if (ids.length === 0) return new Map();
  const rows = await c.all<MedicalRow>(
    `${SELECT_MEDICAL} WHERE r.owner_id = ? AND r.id IN (${ids.map(() => '?').join(', ')})`,
    [ownerId, ...ids],
  );
  return new Map(rows.map((row) => [row.id, toMedicalEvent(row)]));
}

/** Applies every field rule; throws one VALIDATION_FAILED listing all failures. */
function normalizeMedical(dto: CreateMedicalEventInput, today: string): MedicalFields {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | { error: string }): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const fields: MedicalFields = {
    title: take('title', normalizeMedicalTitle(dto.title)),
    occurrenceDate: take('occurrenceDate', checkMedicalEventDate(dto.occurrenceDate, today)),
    notes: dto.notes === undefined ? null : take('notes', normalizeMedicalNotes(dto.notes)),
    providerName:
      dto.providerName === undefined
        ? null
        : take('providerName', normalizeProviderName(dto.providerName)),
  };
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return fields;
}

type MedicalField = 'eventType' | 'title' | 'occurrenceDate' | 'notes' | 'providerName';

/** The merged values and the changed field names (in this order, for the change log). */
interface MedicalChanges {
  next: Pick<MedicalEvent, MedicalField>;
  fields: MedicalField[];
}

/**
 * Merges an update into the current event: a field counts as changed only when its normalized
 * value differs. The date rule runs only for a changed date (`today` is read lazily). Throws one
 * VALIDATION_FAILED listing every failure.
 */
async function mergeMedicalUpdate(
  current: MedicalEvent,
  dto: UpdateMedicalEventInput,
  today: () => Promise<string>,
): Promise<MedicalChanges> {
  const errors: FieldErrors = {};
  const next: Pick<MedicalEvent, MedicalField> = {
    eventType: current.eventType,
    title: current.title,
    occurrenceDate: current.occurrenceDate,
    notes: current.notes,
    providerName: current.providerName,
  };
  const apply = <K extends MedicalField>(field: K, result: MedicalEvent[K] | RuleError) => {
    if (isRuleError(result)) errors[field] = [result.error];
    else next[field] = result;
  };
  if (dto.eventType !== undefined) next.eventType = dto.eventType;
  if (dto.title !== undefined) apply('title', normalizeMedicalTitle(dto.title));
  if (dto.occurrenceDate !== undefined && dto.occurrenceDate !== current.occurrenceDate) {
    apply('occurrenceDate', checkMedicalEventDate(dto.occurrenceDate, await today()));
  }
  if (dto.notes !== undefined) {
    apply('notes', dto.notes === null ? null : normalizeMedicalNotes(dto.notes));
  }
  if (dto.providerName !== undefined) {
    apply(
      'providerName',
      dto.providerName === null ? null : normalizeProviderName(dto.providerName),
    );
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  const order: MedicalField[] = ['eventType', 'title', 'occurrenceDate', 'notes', 'providerName'];
  return { next, fields: order.filter((field) => next[field] !== current[field]) };
}

/** Page query plus `includeVoided`; every field error is reported together. */
function parseMedicalListQuery(query: {
  limit?: number;
  cursor?: string;
  includeVoided?: boolean;
}): { limit: number; cursor?: string; includeVoided: boolean } {
  const errors: FieldErrors = {};
  if (query.includeVoided !== undefined && typeof query.includeVoided !== 'boolean') {
    errors.includeVoided = [INVALID];
  }
  let page: { limit: number; cursor?: string } | undefined;
  try {
    page = parsePageQuery(query);
  } catch (e) {
    if (!(e instanceof DataError) || e.code !== ErrorCode.VALIDATION_FAILED) throw e;
    Object.assign(errors, (e.details as { fields: FieldErrors }).fields);
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return { ...page!, includeVoided: query.includeVoided === true };
}

export function createMedicalRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): MedicalRepository {
  const readEvent = async (c: SqlConnection, id: string): Promise<MedicalEvent> => {
    const row = await c.get<MedicalRow>(`${SELECT_MEDICAL} WHERE r.owner_id = ? AND r.id = ?`, [
      ownerId,
      id,
    ]);
    return toMedicalEvent(row!);
  };

  /** The editable record and its event, after the NOT_FOUND and CONFLICT checks shared by MR-04. */
  const readForChange = async (
    c: SqlConnection,
    id: string,
    version: number,
  ): Promise<{ record: EditableCareRecord; current: MedicalEvent }> => {
    const record = await readEditableCareRecord(c, ownerId, id, 'MEDICAL');
    if (!record) throw notFound();
    const current = await readEvent(c, record.id);
    if (record.status === 'VOIDED') throw conflict(VOIDED_MESSAGE, current);
    if (record.version !== version) throw conflict(CONFLICT_MESSAGE, current);
    return { record, current };
  };

  return {
    async create(rawInput) {
      const dto = parseCreateMedicalEventInput(rawInput);
      return db.write(['care_records', 'medical_events', 'change_log'], async (c) => {
        const pet = await readActivePet(c, ownerId, dto.petId);
        if (!pet) throw notFound();
        const appointmentId = dto.appointmentId ?? null;
        if (appointmentId !== null) await checkVisitLink(c, ownerId, pet.id, appointmentId);
        const input = normalizeMedical(dto, await ownerToday(c, ownerId, deps));
        // Field errors come first; the warning only appears once every field is valid.
        const warning = beforeBirthWarning(pet, input.occurrenceDate);
        if (warning !== null && dto.confirmBeforeBirth !== true) {
          throw confirmationRequired({ occurrenceDate: [warning] });
        }

        const id = deps.newId();
        const at = deps.now().toISOString();
        await insertCareRecord(c, {
          id,
          ownerId,
          petId: pet.id,
          kind: 'MEDICAL',
          occurrenceDate: input.occurrenceDate,
          at,
        });
        await c.run(
          `INSERT INTO medical_events (record_id, owner_id, pet_id, event_type, title, notes, provider_name, appointment_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            ownerId,
            pet.id,
            dto.eventType,
            input.title,
            input.notes,
            input.providerName,
            appointmentId,
          ],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: id,
          entityVersion: 1,
          action: 'medical_event.created',
          fields: [
            'petId',
            'eventType',
            'title',
            'occurrenceDate',
            ...(input.notes === null ? [] : ['notes']),
            ...(input.providerName === null ? [] : ['providerName']),
            ...(appointmentId === null ? [] : ['appointmentId']),
          ],
        });
        const row = await c.get<MedicalRow>(`${SELECT_MEDICAL} WHERE r.owner_id = ? AND r.id = ?`, [
          ownerId,
          id,
        ]);
        return toMedicalEvent(row!);
      });
    },

    async update(rawInput) {
      const dto = parseUpdateMedicalEventInput(rawInput);
      return db.write(['care_records', 'medical_events', 'change_log'], async (c) => {
        const { record, current } = await readForChange(c, dto.id, dto.version);
        const { next, fields } = await mergeMedicalUpdate(current, dto, () =>
          ownerToday(c, ownerId, deps),
        );
        if (fields.includes('occurrenceDate')) {
          const pet = (await readActivePet(c, ownerId, record.pet_id))!;
          const warning = beforeBirthWarning(pet, next.occurrenceDate);
          if (warning !== null && dto.confirmBeforeBirth !== true) {
            throw confirmationRequired({ occurrenceDate: [warning] });
          }
        }
        if (fields.length === 0) return current;

        const at = deps.now().toISOString();
        const { changes } = await c.run(
          `UPDATE care_records SET occurrence_date = ?, version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ? AND status = 'ACTIVE'`,
          [next.occurrenceDate, at, ownerId, record.id, dto.version],
        );
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
        await c.run(
          `UPDATE medical_events SET event_type = ?, title = ?, notes = ?, provider_name = ?
           WHERE owner_id = ? AND record_id = ?`,
          [next.eventType, next.title, next.notes, next.providerName, ownerId, record.id],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: record.id,
          entityVersion: record.version + 1,
          action: 'medical_event.updated',
          fields,
        });
        return readEvent(c, record.id);
      });
    },

    async void(rawInput) {
      const dto = parseVoidMedicalEventInput(rawInput);
      return db.write(['care_records', 'change_log'], async (c) => {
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
        await recordChange(c, deps, {
          ownerId,
          entityType: 'care_record',
          entityId: record.id,
          entityVersion: record.version + 1,
          action: 'medical_event.voided',
          fields: ['status', 'voidReason'],
        });
        return readEvent(c, record.id);
      });
    },

    async listForPet(petId, query = {}) {
      const { limit, cursor, includeVoided } = parseMedicalListQuery(query);
      return db.read(async (c) => {
        const ownedPetId = await readOwnedPetId(c, ownerId, petId);
        if (ownedPetId === undefined) throw notFound();
        const pet = { id: ownedPetId };

        let after: { occurrence_date: string; id: string } | undefined;
        if (cursor !== undefined) {
          after = await c.get<{ occurrence_date: string; id: string }>(
            `SELECT occurrence_date, id FROM care_records
             WHERE owner_id = ? AND pet_id = ? AND id = ? AND kind = 'MEDICAL'`,
            [ownerId, pet.id, cursor],
          );
          if (!after) throw badCursor();
        }
        const rows = await c.all<MedicalRow>(
          `${SELECT_MEDICAL}
           WHERE r.owner_id = ? AND r.pet_id = ? AND (? OR r.status = 'ACTIVE')
             AND (? IS NULL OR (r.occurrence_date, r.id) < (?, ?))
           ORDER BY r.occurrence_date DESC, r.id DESC
           LIMIT ?`,
          [
            ownerId,
            pet.id,
            includeVoided ? 1 : 0,
            after?.id ?? null,
            after?.occurrence_date ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);
        return {
          data: page.map(toMedicalEvent),
          nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        };
      });
    },

    async get(id) {
      const row = UUID.test(id)
        ? await db.read((c) =>
            c.get<MedicalRow>(`${SELECT_MEDICAL} WHERE r.owner_id = ? AND r.id = ?`, [ownerId, id]),
          )
        : undefined;
      if (!row) throw notFound();
      return toMedicalEvent(row);
    },
  };
}

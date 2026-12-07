import {
  checkMedicalEventDate,
  isRuleError,
  normalizeMedicalNotes,
  normalizeMedicalTitle,
  normalizeProviderName,
  type FieldErrors,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { confirmationRequired, notFound, validationFailed } from '../errors';
import {
  beforeBirthWarning,
  insertCareRecord,
  ownerToday,
  readActivePet,
  readOwnedPetId,
} from '../care-records/care-record';
import { UUID, badCursor, parsePageQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type { CreateMedicalEventInput, MedicalEvent, MedicalEventPage } from '../types';
import { parseCreateMedicalEventInput } from './medical-input';

export interface MedicalRepository {
  /** Records an owner-entered medical event: parent, subtype and change log in one write. */
  create(input: CreateMedicalEventInput): Promise<MedicalEvent>;
  /** Any status, archived pets included. Unknown or another owner's → `NOT_FOUND`. */
  get(id: string): Promise<MedicalEvent>;
  /**
   * A pet's ACTIVE medical events, newest date first, ID as tiebreak; archived pets included.
   * The health timeline (MR-03) lists every kind; MR-04 adds voided records here.
   */
  listForPet(petId: string, query?: { limit?: number; cursor?: string }): Promise<MedicalEventPage>;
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
}

const SELECT_MEDICAL = `
  SELECT r.id, r.pet_id, r.occurrence_date, r.status, r.provenance, r.void_reason, r.voided_at,
         r.version, r.created_at, r.updated_at, m.event_type, m.title, m.notes, m.provider_name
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
    status: row.status,
    provenance: row.provenance,
    voidReason: row.void_reason,
    voidedAt: row.voided_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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

export function createMedicalRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): MedicalRepository {
  return {
    async create(rawInput) {
      const dto = parseCreateMedicalEventInput(rawInput);
      return db.write(['care_records', 'medical_events', 'change_log'], async (c) => {
        const pet = await readActivePet(c, ownerId, dto.petId);
        if (!pet) throw notFound();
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
          `INSERT INTO medical_events (record_id, owner_id, pet_id, event_type, title, notes, provider_name)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, ownerId, pet.id, dto.eventType, input.title, input.notes, input.providerName],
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
          ],
        });
        const row = await c.get<MedicalRow>(`${SELECT_MEDICAL} WHERE r.owner_id = ? AND r.id = ?`, [
          ownerId,
          id,
        ]);
        return toMedicalEvent(row!);
      });
    },

    async listForPet(petId, query = {}) {
      const { limit, cursor } = parsePageQuery(query);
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
           WHERE r.owner_id = ? AND r.pet_id = ? AND r.status = 'ACTIVE'
             AND (? IS NULL OR (r.occurrence_date, r.id) < (?, ?))
           ORDER BY r.occurrence_date DESC, r.id DESC
           LIMIT ?`,
          [
            ownerId,
            pet.id,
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

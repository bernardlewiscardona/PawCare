import { isRuleError, localDate, type FieldErrors } from '@pawcare/core';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { SqlConnection } from '../sql';
import type { DataDeps } from '../deps';
import { UUID, parsePageQuery } from '../paging';
import {
  archiveBlocked,
  conflict,
  notFound,
  profileSetupRequired,
  validationFailed,
} from '../errors';
import { INVALID } from '../shape';
import type {
  ArchivePetInput,
  CreatePetInput,
  Pet,
  PetListQuery,
  PetPage,
  RestorePetInput,
  UpdatePetInput,
} from '../types';
import {
  REMINDERS_OFF_SQL,
  readBlockingVisits,
  resumePetReminders,
  suppressPetReminders,
} from './pet-archive';

import {
  DATE_NEEDS_WEIGHT,
  ESTIMATE_NEEDS_DATE,
  ONLY_OTHER,
  petRules,
  toPet,
  type PetRow,
} from './pet-fields';
import { parseCreatePetInput, parsePetVersionInput, parseUpdatePetInput } from './pet-input';
import { mergePetUpdate } from './pet-update';

/** Every pet read: the row plus the derived `reminders_off` (PF-04). */
const PET = `SELECT p.*, ${REMINDERS_OFF_SQL} AS reminders_off`;

const SETUP_MESSAGE = 'Finish setting up your profile before adding a pet.';
const CONFLICT_MESSAGE = 'This pet was changed elsewhere. Review the latest version and try again.';

export interface PetRepository {
  create(input: CreatePetInput): Promise<Pet>;
  /** Active pets by ID; `archived: true` lists archived pets instead (PF-04). */
  list(query?: PetListQuery): Promise<PetPage>;
  get(id: string): Promise<Pet>;
  /** Edits an active pet. Stale `version` → `CONFLICT`; archived or unknown → `NOT_FOUND`. */
  update(input: UpdatePetInput): Promise<Pet>;
  /** The selected pet if active; else the oldest active pet; `null` with none. Never writes. */
  selected(): Promise<Pet | null>;
  /** Stores the selection. Unknown, malformed or archived pets are `NOT_FOUND`. */
  select(id: string): Promise<Pet>;
  /**
   * PF-04: archives an active pet. Errors in order: shape (`VALIDATION_FAILED`), unknown, malformed
   * or another owner's (`NOT_FOUND`); an already archived pet is returned as stored, whatever
   * `version` says; stale `version` (`CONFLICT` with `details.current`); any Planned visit of the pet
   * (`ARCHIVE_BLOCKED` with `details.appointments`, nothing written).
   */
  archive(input: ArchivePetInput): Promise<Pet>;
  /** PF-04: restores an archived pet; an active one is returned as stored. Reminders stay off. */
  restore(input: RestorePetInput): Promise<Pet>;
  /**
   * PF-04: the owner's "Turn reminders back on" for an active pet: every reminder an archive turned
   * off starts again as a new schedule version, future reminders only (a vaccine reminder that fell
   * during the archive arrives late while its due date is ahead). A custom reminder the owner
   * switched off stays off. Nothing turned off → the pet as stored. Archived, unknown, malformed or
   * another owner's → `NOT_FOUND`. No `version`: it changes no pet field.
   */
  resumeReminders(id: string): Promise<Pet>;
}

/** Validated pet fields, before defaults. The weight is kilograms, as in the API. */
interface PetFields {
  name: string;
  species: Pet['species'];
  speciesOther?: string;
  breed?: string;
  sex?: Pet['sex'];
  birthDate?: string;
  birthDateEstimated?: boolean;
  currentWeightKg?: number;
  weightMeasuredOn?: string;
  microchip?: string;
}

/** Applies every field rule; throws one error listing all failures. */
function normalizePet(dto: CreatePetInput, today: string): PetFields {
  const errors: FieldErrors = {};
  const input: PetFields = { name: '', species: dto.species };
  const take = <K extends keyof PetFields>(field: K, result: PetFields[K] | { error: string }) => {
    if (isRuleError(result)) errors[field] = [result.error];
    else input[field] = result as PetFields[K];
  };

  take('name', petRules.name(dto.name));
  if (dto.species === 'OTHER') {
    take('speciesOther', petRules.speciesOther(dto.speciesOther ?? ''));
  } else if (dto.speciesOther !== undefined) {
    errors.speciesOther = [ONLY_OTHER];
  }
  if (dto.breed !== undefined) take('breed', petRules.breed(dto.breed));
  if (dto.sex !== undefined) input.sex = dto.sex;
  if (dto.birthDate !== undefined) take('birthDate', petRules.birthDate(dto.birthDate, today));
  if (dto.birthDateEstimated !== undefined) {
    if (dto.birthDateEstimated && dto.birthDate === undefined) {
      errors.birthDateEstimated = [ESTIMATE_NEEDS_DATE];
    } else {
      input.birthDateEstimated = dto.birthDateEstimated;
    }
  }
  if (dto.weight !== undefined) {
    const grams = petRules.weightGrams(dto.weight);
    if (isRuleError(grams)) errors.weight = [grams.error];
    else input.currentWeightKg = grams / 1000;
  }
  if (dto.weightMeasuredOn !== undefined) {
    if (dto.weight === undefined) {
      errors.weightMeasuredOn = [DATE_NEEDS_WEIGHT];
    } else {
      take('weightMeasuredOn', petRules.weightMeasuredOn(dto.weightMeasuredOn, today));
    }
  }
  if (dto.microchip !== undefined) take('microchip', petRules.microchip(dto.microchip));
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return input;
}

async function readActivePet(
  c: SqlConnection,
  ownerId: string,
  id: string,
): Promise<PetRow | undefined> {
  if (!UUID.test(id)) return undefined;
  return c.get<PetRow>(`${PET} FROM pets p WHERE owner_id = ? AND id = ? AND archived_at IS NULL`, [
    ownerId,
    id,
  ]);
}

async function storeSelection(c: SqlConnection, ownerId: string, petId: string, at: string) {
  await c.run(
    `INSERT INTO pet_selection (owner_id, pet_id, selected_at) VALUES (?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET pet_id = excluded.pet_id, selected_at = excluded.selected_at`,
    [ownerId, petId, at],
  );
}

async function readOwnedPet(c: SqlConnection, ownerId: string, id: string) {
  if (!UUID.test(id)) return undefined;
  return c.get<PetRow>(`${PET} FROM pets p WHERE owner_id = ? AND id = ?`, [ownerId, id]);
}

/** Every query is scoped to `ownerId`, the phone's owner from `ensureOwner`. */
export function createPetRepository(db: Database, deps: DataDeps, ownerId: string): PetRepository {
  /** Sets or clears `archived_at` on the row as read (same version), and logs it. */
  async function setArchivedAt(
    c: SqlConnection,
    row: PetRow,
    archivedAt: string | null,
    action: 'pet.archived' | 'pet.restored',
    at: string,
  ): Promise<void> {
    const { changes } = await c.run(
      `UPDATE pets SET archived_at = ?, version = version + 1, updated_at = ?
        WHERE owner_id = ? AND id = ? AND version = ?`,
      [archivedAt, at, ownerId, row.id, row.version],
    );
    if (changes === 0) throw conflict(CONFLICT_MESSAGE, toPet(row));
    await recordChange(c, deps, {
      ownerId,
      entityType: 'pet',
      entityId: row.id,
      entityVersion: row.version + 1,
      action,
      fields: ['archivedAt'],
    });
  }

  return {
    async create(rawInput) {
      return db.write(['pets', 'pet_selection', 'change_log'], async (c) => {
        const owner = await c.get<{
          id: string;
          time_zone: string;
          profile_completed_at: string | null;
        }>('SELECT id, time_zone, profile_completed_at FROM owners WHERE id = ?', [ownerId]);
        if (!owner || owner.profile_completed_at === null) {
          throw profileSetupRequired(SETUP_MESSAGE);
        }
        const dto = parseCreatePetInput(rawInput);
        const today = localDate(owner.time_zone, deps.now());
        const input = normalizePet(dto, today);
        const id = deps.newId();
        const at = deps.now().toISOString();
        const measuredOn =
          input.currentWeightKg === undefined ? null : (input.weightMeasuredOn ?? today);
        await c.run(
          `INSERT INTO pets (id, owner_id, name, species, species_other, breed, sex, birth_date,
             birth_date_estimated, current_weight_g, weight_measured_on, microchip,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            owner.id,
            input.name,
            input.species,
            input.speciesOther ?? null,
            input.breed ?? null,
            input.sex ?? 'UNKNOWN',
            input.birthDate ?? null,
            input.birthDateEstimated ? 1 : 0,
            input.currentWeightKg === undefined ? null : Math.round(input.currentWeightKg * 1000),
            measuredOn,
            input.microchip ?? null,
            at,
            at,
          ],
        );
        await recordChange(c, deps, {
          ownerId: owner.id,
          entityType: 'pet',
          entityId: id,
          entityVersion: 1,
          action: 'pet.created',
          fields: Object.keys(input),
        });
        await storeSelection(c, ownerId, id, at);
        const row = await c.get<PetRow>(`${PET} FROM pets p WHERE owner_id = ? AND id = ?`, [
          ownerId,
          id,
        ]);
        return toPet(row!);
      });
    },

    async list(query = {}) {
      if (query.archived !== undefined && typeof query.archived !== 'boolean') {
        throw validationFailed({ archived: [INVALID] });
      }
      const { limit, cursor } = parsePageQuery(query);
      const state = query.archived === true ? 'IS NOT NULL' : 'IS NULL';
      const rows = await db.read((c) =>
        c.all<PetRow>(
          `${PET} FROM pets p WHERE owner_id = ? AND archived_at ${state} AND (? IS NULL OR id > ?)
           ORDER BY id LIMIT ?`,
          [ownerId, cursor ?? null, cursor ?? null, limit + 1],
        ),
      );
      const page = rows.slice(0, limit);
      return {
        data: page.map(toPet),
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
      };
    },

    async update(rawInput) {
      const input = parseUpdatePetInput(rawInput);
      return db.write(['pets', 'change_log'], async (c) => {
        const row = await readActivePet(c, ownerId, input.id);
        if (!row) throw notFound();
        const owner = await c.get<{ time_zone: string }>(
          'SELECT time_zone FROM owners WHERE id = ?',
          [ownerId],
        );
        const today = localDate(owner!.time_zone, deps.now());
        const { fields, sets } = mergePetUpdate(row, input, today);
        if (fields.length === 0) {
          if (row.version === input.version) return toPet(row);
          throw conflict(CONFLICT_MESSAGE, toPet(row));
        }

        const at = deps.now().toISOString();
        const { changes } = await c.run(
          `UPDATE pets SET ${sets.map(([column]) => `${column} = ?`).join(', ')},
             version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ? AND archived_at IS NULL`,
          [...sets.map(([, value]) => value), at, ownerId, row.id, input.version],
        );
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, toPet(row));
        const updated = (await readActivePet(c, ownerId, row.id))!;
        await recordChange(c, deps, {
          ownerId,
          entityType: 'pet',
          entityId: row.id,
          entityVersion: updated.version,
          action: 'pet.updated',
          fields,
        });
        return toPet(updated);
      });
    },

    async selected() {
      const row = await db.read(
        async (c) =>
          (await c.get<PetRow>(
            `${PET} FROM pet_selection s
             JOIN pets p ON p.owner_id = s.owner_id AND p.id = s.pet_id
             WHERE s.owner_id = ? AND p.archived_at IS NULL`,
            [ownerId],
          )) ??
          (await c.get<PetRow>(
            `${PET} FROM pets p WHERE owner_id = ? AND archived_at IS NULL ORDER BY id LIMIT 1`,
            [ownerId],
          )),
      );
      return row ? toPet(row) : null;
    },

    async select(id) {
      return db.write(['pet_selection'], async (c) => {
        const row = await readActivePet(c, ownerId, id);
        if (!row) throw notFound();
        await storeSelection(c, ownerId, id, deps.now().toISOString());
        return toPet(row);
      });
    },

    async archive(rawInput) {
      const input = parsePetVersionInput(rawInput);
      return db.write(['pets', 'appointments', 'reminder_schedules', 'change_log'], async (c) => {
        const now = deps.now();
        const row = await readOwnedPet(c, ownerId, input.id);
        if (!row) throw notFound();
        if (row.archived_at !== null) return toPet(row);
        if (row.version !== input.version) throw conflict(CONFLICT_MESSAGE, toPet(row));
        const blocking = await readBlockingVisits(c, ownerId, row.id, now);
        if (blocking.length > 0) throw archiveBlocked(blocking);
        const at = now.toISOString();
        await setArchivedAt(c, row, at, 'pet.archived', at);
        await suppressPetReminders(c, deps, ownerId, row.id, at);
        return toPet((await readOwnedPet(c, ownerId, row.id))!);
      });
    },

    async restore(rawInput) {
      const input = parsePetVersionInput(rawInput);
      return db.write(['pets', 'change_log'], async (c) => {
        const now = deps.now();
        const row = await readOwnedPet(c, ownerId, input.id);
        if (!row) throw notFound();
        if (row.archived_at === null) return toPet(row);
        if (row.version !== input.version) throw conflict(CONFLICT_MESSAGE, toPet(row));
        await setArchivedAt(c, row, null, 'pet.restored', now.toISOString());
        return toPet((await readOwnedPet(c, ownerId, row.id))!);
      });
    },

    async resumeReminders(id) {
      // Declaring `pets` starts a reminder pass (the runner takes a write of schedules alone for
      // its own) and refreshes screens showing `remindersOff`.
      return db.write(
        ['pets', 'reminder_schedules', 'reminder_occurrences', 'change_log'],
        async (c) => {
          const row = await readActivePet(c, ownerId, id);
          if (!row) throw notFound();
          const at = deps.now().toISOString();
          const resumed = await resumePetReminders(c, ownerId, row.id, at);
          if (resumed === 0) return toPet(row);
          await recordChange(c, deps, {
            ownerId,
            entityType: 'pet',
            entityId: row.id,
            entityVersion: row.version,
            action: 'pet.reminders_resumed',
            fields: ['remindersOff'],
          });
          return toPet((await readActivePet(c, ownerId, row.id))!);
        },
      );
    },

    async get(id) {
      const row = UUID.test(id)
        ? await db.read((c) =>
            c.get<PetRow>(`${PET} FROM pets p WHERE owner_id = ? AND id = ?`, [ownerId, id]),
          )
        : undefined;
      if (!row) throw notFound();
      return toPet(row);
    },
  };
}

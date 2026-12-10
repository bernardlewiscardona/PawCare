import { localDate } from '@pawcare/core';
import type { DataDeps } from '../deps';
import { UUID } from '../paging';
import type { SqlConnection } from '../sql';

/**
 * Steps every care-record kind shares (MR-01 medical events, VC-01 vaccines, …).
 *
 * Never write the `care_records` row of a Canceled appointment again: its `updated_at` is the
 * visit's `canceledAt` (AP-04), so any later write would move the "Canceled on" date.
 */

export interface ActivePet {
  id: string;
  name: string;
  birth_date: string | null;
}

/** The owner's active pet, or `undefined` for archived, malformed, unknown or another owner's. */
export async function readActivePet(
  c: SqlConnection,
  ownerId: string,
  petId: string,
): Promise<ActivePet | undefined> {
  if (!UUID.test(petId)) return undefined;
  return c.get<ActivePet>(
    'SELECT id, name, birth_date FROM pets WHERE owner_id = ? AND id = ? AND archived_at IS NULL',
    [ownerId, petId],
  );
}

/** The owner's pet ID, archived included (history stays readable), or `undefined`. */
export async function readOwnedPetId(
  c: SqlConnection,
  ownerId: string,
  petId: string,
): Promise<string | undefined> {
  if (!UUID.test(petId)) return undefined;
  const row = await c.get<{ id: string }>('SELECT id FROM pets WHERE owner_id = ? AND id = ?', [
    ownerId,
    petId,
  ]);
  return row?.id;
}

/** Today's date in the owner's time zone, for "not in the future" and Overdue. */
export async function ownerToday(
  c: SqlConnection,
  ownerId: string,
  deps: DataDeps,
): Promise<string> {
  const owner = await c.get<{ time_zone: string }>('SELECT time_zone FROM owners WHERE id = ?', [
    ownerId,
  ]);
  return localDate(owner!.time_zone, deps.now());
}

/** Inserts the `care_records` parent; the caller writes the subtype row in the same write. */
export async function insertCareRecord(
  c: SqlConnection,
  row: {
    id: string;
    ownerId: string;
    petId: string;
    kind: 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION' | 'APPOINTMENT';
    occurrenceDate: string;
    at: string;
  },
): Promise<void> {
  await c.run(
    `INSERT INTO care_records (id, owner_id, pet_id, kind, occurrence_date, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.ownerId, row.petId, row.kind, row.occurrenceDate, row.at, row.at],
  );
}

/** The "save anyway?" text for a date before the pet's birth date, or `null`. */
export function beforeBirthWarning(pet: ActivePet, date: string): string | null {
  return pet.birth_date !== null && date < pet.birth_date
    ? `This date is before ${pet.name}'s birth date. Save anyway?`
    : null;
}

/** A care record that can still be corrected or voided: its pet is active (MR-04). */
export interface EditableCareRecord {
  id: string;
  pet_id: string;
  status: 'ACTIVE' | 'VOIDED';
  version: number;
  occurrence_date: string;
}

/**
 * The owner's record of this kind whose pet is active, or `undefined` for a malformed, unknown or
 * another owner's ID, or a record of an archived pet (its history is read-only). Voided records are
 * returned: the caller answers them with `CONFLICT`.
 */
export async function readEditableCareRecord(
  c: SqlConnection,
  ownerId: string,
  id: string,
  kind: 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION',
): Promise<EditableCareRecord | undefined> {
  if (!UUID.test(id)) return undefined;
  return c.get<EditableCareRecord>(
    `SELECT r.id, r.pet_id, r.status, r.version, r.occurrence_date
     FROM care_records r
     JOIN pets p ON p.owner_id = r.owner_id AND p.id = r.pet_id
     WHERE r.owner_id = ? AND r.id = ? AND r.kind = ? AND p.archived_at IS NULL`,
    [ownerId, id, kind],
  );
}

/**
 * Voids an ACTIVE care record at `version` (MR-04; reused by VC-01-EDIT and VC-02-EDIT): status,
 * reason, `voided_at`, `version + 1` and `updated_at` in one statement. Returns the rows changed;
 * 0 means it was voided or changed meanwhile. The caller logs the change.
 */
export async function voidCareRecord(
  c: SqlConnection,
  row: { ownerId: string; id: string; version: number; reason: string; at: string },
): Promise<number> {
  const { changes } = await c.run(
    `UPDATE care_records
     SET status = 'VOIDED', void_reason = ?, voided_at = ?, version = version + 1, updated_at = ?
     WHERE owner_id = ? AND id = ? AND version = ? AND status = 'ACTIVE'`,
    [row.reason, row.at, row.at, row.ownerId, row.id, row.version],
  );
  return changes;
}

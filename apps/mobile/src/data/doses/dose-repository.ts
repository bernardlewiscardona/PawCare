import {
  isRuleError,
  localDate,
  nextLocalMidnight,
  normalizeDoseNote,
  type DoseLogStatus,
  type FieldErrors,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type { CorrectDoseInput, Dose, DosePage, LogDoseInput } from '../types';
import { parseCorrectDoseInput, parseLogDoseInput } from './dose-input';

const CONFLICT_MESSAGE =
  'This dose was changed elsewhere. Review the latest version and try again.';

const NOT_YET_MESSAGE = 'You can log this dose on its day.';
const VOIDED_MESSAGE = 'This treatment was voided.';
const AFTER_STOP_MESSAGE = 'This dose is after the treatment was stopped.';

export interface DoseRepository {
  /**
   * A prescription's doses up to the end of today in its zone, newest first, ID as tiebreak.
   * Cancelled doses are never listed; archived pets' doses are. Unknown or another owner's
   * prescription → `NOT_FOUND`.
   */
  listForPrescription(
    prescriptionId: string,
    query?: { limit?: number; cursor?: string },
  ): Promise<DosePage>;
  /** Unknown, cancelled or another owner's → `NOT_FOUND`. */
  get(doseId: string): Promise<Dose>;
  /**
   * The owner records a dose as taken or skipped (at most once per dose). Logging again with the
   * same status and note returns the dose; anything else → `CONFLICT` with the current dose.
   * Archived pet → `NOT_FOUND`; not actionable → `VALIDATION_FAILED` on `doseId`; a bad `note` →
   * on `note`. Never touches stock.
   */
  log(input: LogDoseInput): Promise<Dose>;
  /**
   * Changes a log's status and/or note (`note: null` clears it). Stale `version` → `CONFLICT`;
   * no log → `NOT_FOUND`; nothing changed → the dose as it is. There is no way to remove a log.
   */
  correct(input: CorrectDoseInput): Promise<Dose>;
}

interface DoseRow {
  id: string;
  prescription_id: string;
  pet_id: string;
  scheduled_at_utc: string;
  time_zone: string;
  stopped_at: string | null;
  record_status: 'ACTIVE' | 'VOIDED';
  pet_archived_at: string | null;
  invalidated_at: string | null;
  log_id: string | null;
  log_status: DoseLogStatus | null;
  log_note: string | null;
  log_acted_at: string | null;
  log_version: number | null;
  log_updated_at: string | null;
}

const SELECT_DOSE = `
  SELECT o.id, o.prescription_id, r.pet_id, o.scheduled_at_utc, p.time_zone, p.stopped_at,
         r.status AS record_status, pet.archived_at AS pet_archived_at, o.invalidated_at,
         l.id AS log_id, l.status AS log_status, l.note AS log_note, l.acted_at AS log_acted_at,
         l.version AS log_version, l.updated_at AS log_updated_at
  FROM dose_occurrences o
  JOIN prescriptions p ON p.owner_id = o.owner_id AND p.record_id = o.prescription_id
  JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
  JOIN pets pet ON pet.owner_id = r.owner_id AND pet.id = r.pet_id
  LEFT JOIN dose_logs l ON l.owner_id = o.owner_id AND l.dose_occurrence_id = o.id`;

type DoseAction = 'OK' | 'NOT_FOUND' | 'NOT_YET' | 'VOIDED' | 'AFTER_STOP';

/** Whether the owner may log (unlogged) or correct (logged) this dose now; one rule for both. */
function doseAction(row: DoseRow, now: Date): DoseAction {
  if (row.invalidated_at !== null || row.pet_archived_at !== null) return 'NOT_FOUND';
  // A logged dose is always listed and correctable, whatever day it now falls on.
  if (
    row.log_id === null &&
    localDate(row.time_zone, new Date(row.scheduled_at_utc)) > localDate(row.time_zone, now)
  ) {
    return 'NOT_YET';
  }
  if (row.record_status !== 'ACTIVE') return 'VOIDED';
  // A logged dose can always be corrected, even if a Stop dated before it left it behind.
  // Stop invalidates these doses in the same write, so normally they are NOT_FOUND first;
  // this is a defensive check.
  if (row.log_id === null && row.stopped_at !== null && row.scheduled_at_utc >= row.stopped_at) {
    return 'AFTER_STOP';
  }
  return 'OK';
}

function toDose(row: DoseRow, now: Date): Dose {
  return {
    id: row.id,
    prescriptionId: row.prescription_id,
    petId: row.pet_id,
    scheduledAt: row.scheduled_at_utc,
    timeZone: row.time_zone,
    log:
      row.log_id === null
        ? null
        : {
            status: row.log_status!,
            note: row.log_note,
            actedAt: row.log_acted_at!,
            version: row.log_version!,
            updatedAt: row.log_updated_at!,
          },
    actionable: doseAction(row, now) === 'OK',
  };
}

async function readDose(c: SqlConnection, ownerId: string, id: string) {
  if (!UUID.test(id)) return undefined;
  return c.get<DoseRow>(`${SELECT_DOSE} WHERE o.owner_id = ? AND o.id = ?`, [ownerId, id]);
}

/** The dose to act on, or the error that says why not. */
function actionable(row: DoseRow | undefined, now: Date): DoseRow {
  if (!row) throw notFound();
  const action = doseAction(row, now);
  if (action === 'NOT_FOUND') throw notFound();
  const message = {
    NOT_YET: NOT_YET_MESSAGE,
    VOIDED: VOIDED_MESSAGE,
    AFTER_STOP: AFTER_STOP_MESSAGE,
  };
  if (action !== 'OK') throw validationFailed({ doseId: [message[action]] });
  return row;
}

/** A note as the repository stores it, or one VALIDATION_FAILED on `note`. */
function checkNote(note: string): string | null {
  const result = normalizeDoseNote(note);
  if (isRuleError(result)) {
    const errors: FieldErrors = { note: [result.error] };
    throw validationFailed(errors);
  }
  return result;
}

export function createDoseRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): DoseRepository {
  return {
    async listForPrescription(prescriptionId, query = {}) {
      const { limit, cursor } = parsePageQuery(query);
      const now = deps.now();
      return db.read(async (c) => {
        const rx = UUID.test(prescriptionId)
          ? await c.get<{ time_zone: string }>(
              'SELECT time_zone FROM prescriptions WHERE owner_id = ? AND record_id = ?',
              [ownerId, prescriptionId],
            )
          : undefined;
        if (!rx) throw notFound();

        let after: { scheduled_at_utc: string; id: string } | undefined;
        if (cursor !== undefined) {
          after = await c.get<{ scheduled_at_utc: string; id: string }>(
            `SELECT scheduled_at_utc, id FROM dose_occurrences
             WHERE owner_id = ? AND prescription_id = ? AND id = ?`,
            [ownerId, prescriptionId, cursor],
          );
          if (!after) throw badCursor();
        }
        const rows = await c.all<DoseRow>(
          `${SELECT_DOSE}
           WHERE o.owner_id = ? AND o.prescription_id = ? AND o.invalidated_at IS NULL
             AND (o.scheduled_at_utc < ? OR l.id IS NOT NULL)
             AND (? IS NULL OR (o.scheduled_at_utc, o.id) < (?, ?))
           ORDER BY o.scheduled_at_utc DESC, o.id DESC
           LIMIT ?`,
          [
            ownerId,
            prescriptionId,
            nextLocalMidnight(rx.time_zone, now),
            after?.id ?? null,
            after?.scheduled_at_utc ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);
        return {
          data: page.map((row) => toDose(row, now)),
          nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
        };
      });
    },

    async get(doseId) {
      const row = await db.read((c) => readDose(c, ownerId, doseId));
      if (!row || row.invalidated_at !== null) throw notFound();
      return toDose(row, deps.now());
    },

    async log(rawInput) {
      const input = parseLogDoseInput(rawInput);
      // A blank note normalizes to null and counts as no note sent.
      const note = input.note === undefined ? undefined : (checkNote(input.note) ?? undefined);
      return db.write(['dose_logs', 'change_log'], async (c) => {
        const now = deps.now();
        const row = actionable(await readDose(c, ownerId, input.doseId), now);
        if (row.log_id !== null) {
          // A repeated tap creates nothing; a different answer is never silently overwritten.
          if (row.log_status === input.status && (note === undefined || note === row.log_note)) {
            return toDose(row, now);
          }
          throw conflict(CONFLICT_MESSAGE, toDose(row, now));
        }

        const at = now.toISOString();
        const logId = deps.newId();
        await c.run(
          `INSERT INTO dose_logs (id, owner_id, dose_occurrence_id, status, acted_at, actor_owner_id,
             note, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [logId, ownerId, row.id, input.status, at, ownerId, note ?? null, at, at],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'dose_log',
          entityId: logId,
          entityVersion: 1,
          action: 'dose.logged',
          fields: note === undefined ? ['status'] : ['status', 'note'],
        });
        return toDose((await readDose(c, ownerId, row.id))!, now);
      });
    },

    async correct(rawInput) {
      const input = parseCorrectDoseInput(rawInput);
      const note =
        input.note === undefined || input.note === null ? input.note : checkNote(input.note);
      return db.write(['dose_logs', 'change_log'], async (c) => {
        const now = deps.now();
        const found = await readDose(c, ownerId, input.doseId);
        if (found && found.log_id === null && found.invalidated_at === null) throw notFound();
        const row = actionable(found, now);
        if (row.log_version !== input.version) throw conflict(CONFLICT_MESSAGE, toDose(row, now));

        const fields: string[] = [];
        if (input.status !== undefined && input.status !== row.log_status) fields.push('status');
        if (note !== undefined && note !== row.log_note) fields.push('note');
        if (fields.length === 0) return toDose(row, now);

        const at = now.toISOString();
        await c.run(
          `UPDATE dose_logs SET status = ?, note = ?, acted_at = ?, updated_at = ?,
             version = version + 1
           WHERE owner_id = ? AND id = ?`,
          [
            input.status ?? row.log_status,
            note === undefined ? row.log_note : note,
            at,
            at,
            ownerId,
            row.log_id,
          ],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'dose_log',
          entityId: row.log_id!,
          entityVersion: row.log_version! + 1,
          action: 'dose.log_corrected',
          fields,
        });
        return toDose((await readDose(c, ownerId, row.id))!, now);
      });
    },
  };
}

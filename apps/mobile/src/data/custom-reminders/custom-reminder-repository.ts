import {
  checkDate,
  checkDeliveryTime,
  checkEndDate,
  checkReminderStart,
  isRuleError,
  nextCustomTrigger,
  normalizeReminderTitle,
  type CustomTiming,
  type FieldErrors,
  type RuleError,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import { readActivePet, readOwnedPetId } from '../care-records/care-record';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { notFound, validationFailed } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type { CreateCustomReminderInput, CustomReminder, CustomReminderPage } from '../types';
import { parseCreateCustomReminderInput } from './custom-reminder-input';

export interface CustomReminderRepository {
  /**
   * Writes a reminder for an active pet, in the owner's current zone, with its schedule row and
   * change log in one write. Every field error is listed together. An archived, unknown or
   * another owner's pet is `NOT_FOUND`.
   */
  create(input: CreateCustomReminderInput): Promise<CustomReminder>;
  /** Any status, archived pets included. Unknown or another owner's → `NOT_FOUND`. */
  get(id: string): Promise<CustomReminder>;
  /**
   * The owner's reminders by start time, ID as tiebreak. Without `petId`, archived pets'
   * reminders are left out; with one (archived included) they show as `DISABLED`.
   */
  list(query?: { petId?: string; limit?: number; cursor?: string }): Promise<CustomReminderPage>;
}

interface CustomReminderRow {
  id: string;
  pet_id: string;
  title: string;
  starts_at_local: string;
  time_zone: string;
  recurrence: CustomReminder['recurrence'];
  ends_on: string | null;
  enabled: number;
  repeated_time: CustomReminder['repeatedTime'];
  created_at: string;
  updated_at: string;
  version: number;
  pet_archived: number;
  schedule_id: string | null;
  suppressed_by_archive: number | null;
}

const SELECT_CUSTOM = `
  SELECT c.id, c.pet_id, c.title, c.starts_at_local, c.time_zone, c.recurrence, c.ends_on,
         c.enabled, c.repeated_time, c.created_at, c.updated_at, c.version,
         p.archived_at IS NOT NULL AS pet_archived,
         s.id AS schedule_id, s.suppressed_by_archive
  FROM custom_reminders c
  JOIN pets p ON p.owner_id = c.owner_id AND p.id = c.pet_id
  LEFT JOIN reminder_schedules s ON s.owner_id = c.owner_id AND s.custom_reminder_id = c.id`;

/** The slots (occurrence keys without `custom:{id}:`) already shown or suppressed. */
async function readDoneSlots(
  c: SqlConnection,
  ownerId: string,
  rows: CustomReminderRow[],
): Promise<Map<string, Set<string>>> {
  const done = new Map<string, Set<string>>();
  const withSchedule = rows.filter((row) => row.schedule_id !== null);
  if (withSchedule.length === 0) return done;
  const found = await c.all<{ schedule_id: string; occurrence_key: string }>(
    `SELECT DISTINCT schedule_id, occurrence_key FROM reminder_occurrences
     WHERE owner_id = ? AND state IN ('AVAILABLE', 'SUPPRESSED')
       AND schedule_id IN (${withSchedule.map(() => '?').join(', ')})`,
    [ownerId, ...withSchedule.map((row) => row.schedule_id)],
  );
  const byReminder = new Map(withSchedule.map((row) => [row.schedule_id!, row.id]));
  for (const { schedule_id, occurrence_key } of found) {
    const id = byReminder.get(schedule_id)!;
    const prefix = `custom:${id}:`;
    if (!occurrence_key.startsWith(prefix)) continue;
    const set = done.get(id) ?? new Set<string>();
    set.add(occurrence_key.slice(prefix.length));
    done.set(id, set);
  }
  return done;
}

function toCustomReminder(
  row: CustomReminderRow,
  done: ReadonlySet<string>,
  now: Date,
): CustomReminder {
  const timing: CustomTiming = {
    startsAtLocal: row.starts_at_local,
    repeatedTime: row.repeated_time,
    recurrence: row.recurrence,
    endsOn: row.ends_on,
    timeZone: row.time_zone,
  };
  const trigger = nextCustomTrigger(timing, now, done);
  let status: CustomReminder['status'];
  let offReason: CustomReminder['offReason'] = null;
  if (trigger === null) status = row.recurrence === 'NONE' ? 'PAST' : 'ENDED';
  else if (row.enabled === 0) {
    status = 'DISABLED';
    offReason = 'OWNER';
  } else if (row.pet_archived === 1 || row.suppressed_by_archive === 1) {
    status = 'DISABLED';
    offReason = 'PET_ARCHIVED';
  } else status = 'ACTIVE';
  return {
    id: row.id,
    petId: row.pet_id,
    title: row.title,
    startDate: row.starts_at_local.slice(0, 10),
    startTime: row.starts_at_local.slice(11, 16),
    repeatedTime: row.repeated_time,
    recurrence: row.recurrence,
    endsOn: row.ends_on,
    timeZone: row.time_zone,
    enabled: row.enabled === 1,
    status,
    offReason,
    nextTriggerAt: status === 'ACTIVE' ? trigger!.instant : null,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function toCustomReminders(
  c: SqlConnection,
  ownerId: string,
  rows: CustomReminderRow[],
  now: Date,
): Promise<CustomReminder[]> {
  const done = await readDoneSlots(c, ownerId, rows);
  return rows.map((row) => toCustomReminder(row, done.get(row.id) ?? new Set(), now));
}

/** One reminder of this owner (any status), or `undefined`; Task 5 reuses it after a write. */
export async function readCustomReminder(
  c: SqlConnection,
  ownerId: string,
  id: string,
  now: Date,
): Promise<CustomReminder | undefined> {
  if (!UUID.test(id)) return undefined;
  const row = await c.get<CustomReminderRow>(`${SELECT_CUSTOM} WHERE c.owner_id = ? AND c.id = ?`, [
    ownerId,
    id,
  ]);
  return row ? (await toCustomReminders(c, ownerId, [row], now))[0] : undefined;
}

interface CustomFields {
  title: string;
  startsAtLocal: string;
  repeatedTime: CustomReminder['repeatedTime'];
  endsOn: string | null;
}

/** Applies every field rule; throws one VALIDATION_FAILED listing all failures. */
function normalizeCustom(dto: CreateCustomReminderInput, zone: string, now: Date): CustomFields {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | RuleError): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined as T;
    }
    return result as T;
  };
  const title = take('title', normalizeReminderTitle(dto.title));
  const date = take('startDate', checkDate(dto.startDate));
  const time = take('startTime', checkDeliveryTime(dto.startTime));
  let repeatedTime: CustomReminder['repeatedTime'] = null;
  if (date !== undefined && time !== undefined) {
    const start = take(
      'startTime',
      checkReminderStart({ date, time, repeated: dto.repeated }, zone, now),
    );
    if (start !== undefined) repeatedTime = start.repeatedTime;
  }
  let endsOn: string | null = null;
  if (dto.endsOn !== undefined && dto.endsOn !== null) {
    if (dto.recurrence !== 'DAILY') {
      errors.endsOn = ['Only a daily reminder can have an end date.'];
    } else if (date !== undefined) {
      endsOn = take('endsOn', checkEndDate(dto.endsOn, date));
    } else {
      // The start date is invalid, so only the end date's own form can be judged.
      take('endsOn', checkDate(dto.endsOn));
    }
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return { title, startsAtLocal: `${date}T${time}:00`, repeatedTime, endsOn };
}

export function createCustomReminderRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): CustomReminderRepository {
  return {
    async create(rawInput) {
      const dto = parseCreateCustomReminderInput(rawInput);
      return db.write(['custom_reminders', 'reminder_schedules', 'change_log'], async (c) => {
        const owner = await c.get<{ time_zone: string }>(
          'SELECT time_zone FROM owners WHERE id = ?',
          [ownerId],
        );
        const pet = await readActivePet(c, ownerId, dto.petId);
        if (!pet) throw notFound();
        const zone = owner!.time_zone;
        const input = normalizeCustom(dto, zone, deps.now());

        const id = deps.newId();
        const at = deps.now().toISOString();
        await c.run(
          `INSERT INTO custom_reminders
             (id, owner_id, pet_id, title, starts_at_local, time_zone, recurrence, ends_on,
              repeated_time, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            ownerId,
            pet.id,
            input.title,
            input.startsAtLocal,
            zone,
            dto.recurrence,
            input.endsOn,
            input.repeatedTime,
            at,
            at,
          ],
        );
        await c.run(
          `INSERT INTO reminder_schedules (id, owner_id, custom_reminder_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          [deps.newId(), ownerId, id, at, at],
        );
        await recordChange(c, deps, {
          ownerId,
          entityType: 'custom_reminder',
          entityId: id,
          entityVersion: 1,
          action: 'custom_reminder.created',
          fields: ['title', 'startsAtLocal', 'recurrence', 'endsOn'],
        });
        return (await readCustomReminder(c, ownerId, id, deps.now()))!;
      });
    },

    async get(id) {
      const reminder = await db.read((c) => readCustomReminder(c, ownerId, id, deps.now()));
      if (!reminder) throw notFound();
      return reminder;
    },

    async list(query = {}) {
      const { limit, cursor } = parsePageQuery(query);
      return db.read(async (c) => {
        let petId: string | null = null;
        if (query.petId !== undefined) {
          const owned = await readOwnedPetId(c, ownerId, query.petId);
          if (owned === undefined) throw notFound();
          petId = owned;
        }
        let after: { starts_at_local: string; id: string } | undefined;
        if (cursor !== undefined) {
          after = await c.get<{ starts_at_local: string; id: string }>(
            `SELECT c.starts_at_local, c.id FROM custom_reminders c
             JOIN pets p ON p.owner_id = c.owner_id AND p.id = c.pet_id
             WHERE c.owner_id = ? AND c.id = ? AND (? IS NULL AND p.archived_at IS NULL OR c.pet_id = ?)`,
            [ownerId, cursor, petId, petId],
          );
          if (!after) throw badCursor();
        }
        const rows = await c.all<CustomReminderRow>(
          `${SELECT_CUSTOM}
           WHERE c.owner_id = ? AND (? IS NULL AND p.archived_at IS NULL OR c.pet_id = ?)
             AND (? IS NULL OR (c.starts_at_local, c.id) > (?, ?))
           ORDER BY c.starts_at_local ASC, c.id ASC
           LIMIT ?`,
          [
            ownerId,
            petId,
            petId,
            after?.id ?? null,
            after?.starts_at_local ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);
        return {
          data: await toCustomReminders(c, ownerId, page, deps.now()),
          nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        };
      });
    },
  };
}

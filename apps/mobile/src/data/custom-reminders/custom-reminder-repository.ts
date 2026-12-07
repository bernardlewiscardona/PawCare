import {
  checkDate,
  checkDeliveryTime,
  checkEndDate,
  checkReminderStart,
  customTriggers,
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
import { conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type {
  CreateCustomReminderInput,
  CustomReminder,
  CustomReminderPage,
  SetCustomReminderEnabledInput,
  UpdateCustomReminderInput,
} from '../types';
import {
  parseCreateCustomReminderInput,
  parseSetCustomReminderEnabledInput,
  parseUpdateCustomReminderInput,
} from './custom-reminder-input';

const CONFLICT_MESSAGE =
  'This reminder was changed elsewhere. Review the latest version and try again.';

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
   * Edits the title, start or end date; fields not sent keep their value. The recurrence and the
   * pet can't change. The start rules run only when the start changes, and a daily reminder's
   * start date can't change once it has begun. Nothing changed returns the reminder as it is.
   * Errors in order: shape, `NOT_FOUND` (unknown, another owner's, or an archived pet's),
   * stale `version` (`CONFLICT`), then every field error together.
   */
  update(input: UpdateCustomReminderInput): Promise<CustomReminder>;
  /**
   * Turns a reminder off or on. "On" means enabled and not suppressed by an archive, so enabling
   * after a pet restore clears the suppression and makes a new schedule version; nothing is
   * back-filled. The same state returns the reminder as it is. Same error order as `update`.
   */
  setEnabled(input: SetCustomReminderEnabledInput): Promise<CustomReminder>;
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

/**
 * The slots (occurrence keys without `custom:{id}:`) already shown or suppressed, plus slots
 * whose alert time has passed while still PENDING (the pass never plans those again).
 */
async function readDoneSlots(
  c: SqlConnection,
  ownerId: string,
  rows: CustomReminderRow[],
  now: Date,
): Promise<Map<string, Set<string>>> {
  const done = new Map<string, Set<string>>();
  const withSchedule = rows.filter((row) => row.schedule_id !== null);
  if (withSchedule.length === 0) return done;
  const found = await c.all<{ schedule_id: string; occurrence_key: string }>(
    `SELECT DISTINCT schedule_id, occurrence_key FROM reminder_occurrences
     WHERE owner_id = ?
       AND (state IN ('AVAILABLE', 'SUPPRESSED') OR (state = 'PENDING' AND trigger_at_utc <= ?))
       AND schedule_id IN (${withSchedule.map(() => '?').join(', ')})`,
    [ownerId, now.toISOString(), ...withSchedule.map((row) => row.schedule_id)],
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
  else if (row.pet_archived === 1) {
    // Read-only while the pet is archived, whatever the owner's switch says.
    status = 'DISABLED';
    offReason = 'PET_ARCHIVED';
  } else if (row.enabled === 0) {
    status = 'DISABLED';
    offReason = 'OWNER';
  } else if (row.suppressed_by_archive === 1) {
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
  const done = await readDoneSlots(c, ownerId, rows, now);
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

/** The merged values and the changed field names (in the change log's order). */
interface CustomChanges {
  next: CustomFields;
  fields: ('title' | 'startsAtLocal' | 'repeatedTime' | 'endsOn')[];
}

/**
 * Merges an update into the current reminder: a field counts as changed only when its normalized
 * value differs. The start rules run only for a changed start; a daily reminder that has begun
 * keeps its start date and only checks the new time's format. Throws one VALIDATION_FAILED
 * listing every failure.
 */
function mergeCustomUpdate(
  current: CustomReminder,
  dto: UpdateCustomReminderInput,
  now: Date,
): CustomChanges {
  const errors: FieldErrors = {};
  const take = <T>(field: string, result: T | RuleError, fallback: T): T => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return fallback;
    }
    return result;
  };
  const was: CustomFields = {
    title: current.title,
    startsAtLocal: `${current.startDate}T${current.startTime}:00`,
    repeatedTime: current.repeatedTime,
    endsOn: current.endsOn,
  };
  const next: CustomFields = { ...was };
  const begun = current.recurrence === 'DAILY' && isStarted(current, now);
  if (dto.title !== undefined)
    next.title = take('title', normalizeReminderTitle(dto.title), next.title);

  let date = current.startDate;
  let time = current.startTime;
  let dateOk = true;
  if (dto.startDate !== undefined && dto.startDate !== current.startDate) {
    const checked = checkDate(dto.startDate);
    if (isRuleError(checked)) {
      errors.startDate = [checked.error];
      dateOk = false;
    } else date = checked;
  }
  if (dto.startTime !== undefined && dto.startTime !== current.startTime) {
    const checked = checkDeliveryTime(dto.startTime);
    if (isRuleError(checked)) {
      errors.startTime = [checked.error];
      dateOk = false;
    } else time = checked;
  }
  // A begun daily keeps its repeated-time choice unless its time of day moves.
  const repeatedChanged =
    !begun &&
    dto.repeated !== undefined &&
    current.repeatedTime !== null &&
    dto.repeated !== current.repeatedTime;
  const startChanged = date !== current.startDate || time !== current.startTime || repeatedChanged;
  if (startChanged && dateOk) {
    const zone = current.timeZone;
    if (begun) {
      if (date !== current.startDate) {
        errors.startDate = ["The start date can't change after a daily reminder has begun."];
      } else {
        // Only the time of day moves; the choice for a repeated start time no longer applies.
        next.startsAtLocal = `${date}T${time}:00`;
        next.repeatedTime = null;
      }
    } else {
      const start = take(
        'startTime',
        checkReminderStart({ date, time, repeated: dto.repeated }, zone, now),
        undefined,
      );
      if (start !== undefined) {
        next.startsAtLocal = `${date}T${time}:00`;
        next.repeatedTime = start.repeatedTime;
      }
    }
  }

  const endsOnSent = dto.endsOn !== undefined;
  if (endsOnSent) next.endsOn = dto.endsOn ?? null;
  if (next.endsOn !== null && (endsOnSent || dto.startDate !== undefined)) {
    if (current.recurrence !== 'DAILY') {
      errors.endsOn = ['Only a daily reminder can have an end date.'];
    } else if (dateOk) {
      next.endsOn = take('endsOn', checkEndDate(next.endsOn, date), current.endsOn);
    } else {
      take('endsOn', checkDate(next.endsOn), current.endsOn);
    }
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);

  const fields: CustomChanges['fields'] = [];
  for (const field of ['title', 'startsAtLocal', 'repeatedTime', 'endsOn'] as const) {
    if (next[field] !== was[field]) fields.push(field);
  }
  return { next, fields };
}

/**
 * Whether the first alert of the reminder's current start is already behind `now`. Read from
 * the shared trigger function, which shifts a time lost to a clock change and takes the earlier
 * of a repeated one, so a zone change never makes a start weeks ahead look begun.
 */
function isStarted(current: CustomReminder, now: Date): boolean {
  const first = customTriggers(
    {
      startsAtLocal: `${current.startDate}T${current.startTime}:00`,
      repeatedTime: current.repeatedTime,
      recurrence: current.recurrence,
      endsOn: current.endsOn,
      timeZone: current.timeZone,
    },
    current.startDate,
    current.startDate,
  )[0];
  return first !== undefined && Date.parse(first.instant) <= now.getTime();
}

export function createCustomReminderRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): CustomReminderRepository {
  /** The reminder after the NOT_FOUND and CONFLICT checks shared by update and setEnabled. */
  const readForChange = async (
    c: SqlConnection,
    id: string,
    version: number,
    now: Date,
  ): Promise<CustomReminder> => {
    const current = await readCustomReminder(c, ownerId, id, now);
    // An archived pet's reminders are read-only.
    if (!current || !(await readActivePet(c, ownerId, current.petId))) throw notFound();
    if (current.version !== version) throw conflict(CONFLICT_MESSAGE, current);
    return current;
  };

  return {
    async create(rawInput) {
      const dto = parseCreateCustomReminderInput(rawInput);
      return db.write(['custom_reminders', 'reminder_schedules', 'change_log'], async (c) => {
        const now = deps.now();
        const owner = await c.get<{ time_zone: string }>(
          'SELECT time_zone FROM owners WHERE id = ?',
          [ownerId],
        );
        const pet = await readActivePet(c, ownerId, dto.petId);
        if (!pet) throw notFound();
        const zone = owner!.time_zone;
        const input = normalizeCustom(dto, zone, now);

        const id = deps.newId();
        const at = now.toISOString();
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
        return (await readCustomReminder(c, ownerId, id, now))!;
      });
    },

    async get(id) {
      const reminder = await db.read((c) => readCustomReminder(c, ownerId, id, deps.now()));
      if (!reminder) throw notFound();
      return reminder;
    },

    async update(rawInput) {
      const dto = parseUpdateCustomReminderInput(rawInput);
      return db.write(['custom_reminders', 'change_log'], async (c) => {
        const now = deps.now();
        const current = await readForChange(c, dto.id, dto.version, now);
        const { next, fields } = mergeCustomUpdate(current, dto, now);
        if (fields.length === 0) return current;

        const { changes } = await c.run(
          `UPDATE custom_reminders
              SET title = ?, starts_at_local = ?, repeated_time = ?, ends_on = ?,
                  version = version + 1, updated_at = ?
            WHERE owner_id = ? AND id = ? AND version = ?`,
          [
            next.title,
            next.startsAtLocal,
            next.repeatedTime,
            next.endsOn,
            now.toISOString(),
            ownerId,
            current.id,
            dto.version,
          ],
        );
        if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
        await recordChange(c, deps, {
          ownerId,
          entityType: 'custom_reminder',
          entityId: current.id,
          entityVersion: current.version + 1,
          action: 'custom_reminder.updated',
          fields,
        });
        return (await readCustomReminder(c, ownerId, current.id, now))!;
      });
    },

    async setEnabled(rawInput) {
      const dto = parseSetCustomReminderEnabledInput(rawInput);
      return db.write(
        ['custom_reminders', 'reminder_schedules', 'reminder_occurrences', 'change_log'],
        async (c) => {
          const now = deps.now();
          const current = await readForChange(c, dto.id, dto.version, now);
          const schedule = await c.get<{ id: string; suppressed_by_archive: number }>(
            `SELECT id, suppressed_by_archive FROM reminder_schedules
              WHERE owner_id = ? AND custom_reminder_id = ?`,
            [ownerId, current.id],
          );
          const suppressed = schedule?.suppressed_by_archive === 1;
          // "On" is enabled and not held off by an archive; a restore leaves `enabled` at 1.
          const isOn = current.enabled && !suppressed;
          if (isOn === dto.enabled) return current;

          const at = now.toISOString();
          const { changes } = await c.run(
            `UPDATE custom_reminders SET enabled = ?, version = version + 1, updated_at = ?
              WHERE owner_id = ? AND id = ? AND version = ?`,
            [dto.enabled ? 1 : 0, at, ownerId, current.id, dto.version],
          );
          if (changes === 0) throw conflict(CONFLICT_MESSAGE, current);
          if (dto.enabled && suppressed) {
            // The owner's explicit "recreate" after a restore: a new schedule version, and the
            // future alerts the archive suppressed are canceled so the pass makes them again.
            await c.run(
              `UPDATE reminder_schedules
                  SET suppressed_by_archive = 0, schedule_version = schedule_version + 1,
                      version = version + 1, updated_at = ?
                WHERE owner_id = ? AND id = ?`,
              [at, ownerId, schedule!.id],
            );
            await c.run(
              `UPDATE reminder_occurrences SET state = 'CANCELED', updated_at = ?
                WHERE owner_id = ? AND schedule_id = ? AND state = 'SUPPRESSED'
                  AND trigger_at_utc > ?`,
              [at, ownerId, schedule!.id, at],
            );
          }
          await recordChange(c, deps, {
            ownerId,
            entityType: 'custom_reminder',
            entityId: current.id,
            entityVersion: current.version + 1,
            action: dto.enabled ? 'custom_reminder.enabled' : 'custom_reminder.disabled',
            fields: ['enabled'],
          });
          return (await readCustomReminder(c, ownerId, current.id, now))!;
        },
      );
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

/**
 * RM-03: when the owner's zone changes, every custom reminder (archived pets' included) takes the
 * new zone. The wall time stays as entered and the next pass moves the alerts. `version` and
 * `updated_at` don't change: this is not an owner edit. The eager move matters because `update`
 * judges a changed start in the reminder's own `time_zone`. Runs inside the caller's write, which
 * must include `'custom_reminders'` and `'change_log'`.
 */
export async function followOwnerZoneForCustomReminders(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  timeZone: string,
): Promise<void> {
  const moving = await c.all<{ id: string; version: number }>(
    `SELECT id, version FROM custom_reminders
     WHERE owner_id = ? AND time_zone <> ? ORDER BY id`,
    [ownerId, timeZone],
  );
  for (const row of moving) {
    await c.run('UPDATE custom_reminders SET time_zone = ? WHERE owner_id = ? AND id = ?', [
      timeZone,
      ownerId,
      row.id,
    ]);
    await recordChange(c, deps, {
      ownerId,
      entityType: 'custom_reminder',
      entityId: row.id,
      entityVersion: row.version,
      action: 'custom_reminder.zone_followed',
      fields: ['timeZone'],
    });
  }
}

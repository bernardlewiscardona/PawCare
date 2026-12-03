import {
  type FieldErrors,
  type RuleError,
  checkAppointmentLead,
  checkDeliveryTime,
  checkTimeZone,
  checkVaccineLead,
  isRuleError,
  localDate,
  observesDst,
  resolveLocalTime,
} from '@pawcare/core';
import { recordChange } from '../change-log';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { conflict, notFound, validationFailed } from '../errors';
import type { SqlConnection, SqlValue } from '../sql';
import type {
  ReminderPreferences,
  TimeZoneChangePreview,
  UpdateReminderPreferencesInput,
} from '../types';
import { parseUpdateReminderPreferencesInput } from './preferences-input';

const FIELDS = [
  'pushEnabled',
  'appointmentLeadMinutes',
  'vaccineLeadDays',
  'dateOnlyDeliveryTime',
] as const;
type Field = (typeof FIELDS)[number];
type Changes = Partial<Record<Field, boolean | number | string>>;

const COLUMNS: Record<Field, string> = {
  pushEnabled: 'push_enabled',
  appointmentLeadMinutes: 'appointment_lead_minutes',
  vaccineLeadDays: 'vaccine_lead_days',
  dateOnlyDeliveryTime: 'date_only_delivery_time',
};

const CONFLICT_MESSAGE =
  'Your reminder settings were changed elsewhere. Review the latest version and try again.';

interface PreferencesRow {
  owner_id: string;
  push_enabled: 0 | 1;
  appointment_lead_minutes: 60 | 1440;
  vaccine_lead_days: 1 | 7;
  date_only_delivery_time: string;
  updated_at: string;
  version: number;
}

export interface ReminderPreferencesRepository {
  get(): Promise<ReminderPreferences>;
  update(input: UpdateReminderPreferencesInput): Promise<ReminderPreferences>;
  /** What a time-zone change would move; read-only. Confirm with `owner.update({ timeZone })`. */
  previewTimeZoneChange(timeZone: string): Promise<TimeZoneChangePreview>;
  /** The phone's zone when the app should offer to move reminders to it, else `null`. */
  zonePrompt(phoneZone: string): Promise<{ phoneZone: string } | null>;
  /** Remembers "keep my zone" for this phone zone, so the app doesn't ask again on this trip. */
  declineZone(phoneZone: string): Promise<void>;
}

function toPreferences(row: PreferencesRow): ReminderPreferences {
  return {
    pushEnabled: row.push_enabled === 1,
    appointmentLeadMinutes: row.appointment_lead_minutes,
    vaccineLeadDays: row.vaccine_lead_days,
    dateOnlyDeliveryTime: row.date_only_delivery_time.slice(0, 5),
    version: row.version,
    updatedAt: row.updated_at,
  };
}

/** Stored values, in the contract's form, for comparing with an update. */
function contractValues(row: PreferencesRow): Record<Field, boolean | number | string> {
  const p = toPreferences(row);
  return {
    pushEnabled: p.pushEnabled,
    appointmentLeadMinutes: p.appointmentLeadMinutes,
    vaccineLeadDays: p.vaccineLeadDays,
    dateOnlyDeliveryTime: p.dateOnlyDeliveryTime,
  };
}

function toColumnValue(field: Field, value: boolean | number | string): SqlValue {
  if (field === 'pushEnabled') return value ? 1 : 0;
  if (field === 'dateOnlyDeliveryTime') return `${value as string}:00`;
  return value as number;
}

/** Applies the field rules to every field present; throws one error listing all failures. */
function normalizeChanges(input: UpdateReminderPreferencesInput): Changes {
  const changes: Changes = {};
  const errors: FieldErrors = {};
  const apply = (field: Field, result: boolean | number | string | RuleError) => {
    if (isRuleError(result)) errors[field] = [result.error];
    else changes[field] = result;
  };
  if (input.pushEnabled !== undefined) apply('pushEnabled', input.pushEnabled);
  if (input.appointmentLeadMinutes !== undefined)
    apply('appointmentLeadMinutes', checkAppointmentLead(input.appointmentLeadMinutes));
  if (input.vaccineLeadDays !== undefined)
    apply('vaccineLeadDays', checkVaccineLead(input.vaccineLeadDays));
  if (input.dateOnlyDeliveryTime !== undefined)
    apply('dateOnlyDeliveryTime', checkDeliveryTime(input.dateOnlyDeliveryTime));
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return changes;
}

/** The calendar day after `date` (`YYYY-MM-DD`). */
function nextDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + 1)).toISOString().slice(0, 10);
}

async function ownerZone(c: SqlConnection, ownerId: string): Promise<string> {
  const row = await c.get<{ time_zone: string }>('SELECT time_zone FROM owners WHERE id = ?', [
    ownerId,
  ]);
  if (!row) throw notFound();
  return row.time_zone;
}

async function readRow(c: SqlConnection, ownerId: string): Promise<PreferencesRow> {
  const row = await c.get<PreferencesRow>('SELECT * FROM reminder_preferences WHERE owner_id = ?', [
    ownerId,
  ]);
  if (!row) throw notFound();
  return row;
}

export function createReminderPreferencesRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): ReminderPreferencesRepository {
  return {
    async get() {
      return toPreferences(await db.read((c) => readRow(c, ownerId)));
    },

    async update(rawInput) {
      const input = parseUpdateReminderPreferencesInput(rawInput);
      const changes = normalizeChanges(input);

      return db.write(['reminder_preferences', 'change_log'], async (c) => {
        const current = await readRow(c, ownerId);
        const stored = contractValues(current);
        const changed = FIELDS.filter((f) => changes[f] !== undefined && changes[f] !== stored[f]);
        if (changed.length === 0) {
          if (current.version === input.version) return toPreferences(current);
          throw conflict(CONFLICT_MESSAGE, toPreferences(current));
        }

        const at = deps.now().toISOString();
        const { changes: count } = await c.run(
          `UPDATE reminder_preferences
           SET ${changed.map((f) => `${COLUMNS[f]} = ?`).join(', ')},
               version = version + 1, updated_at = ?
           WHERE owner_id = ? AND version = ?`,
          [...changed.map((f) => toColumnValue(f, changes[f]!)), at, ownerId, input.version],
        );
        const updated = await readRow(c, ownerId);
        if (count === 0) throw conflict(CONFLICT_MESSAGE, toPreferences(updated));

        await recordChange(c, deps, {
          ownerId,
          entityType: 'reminder_preferences',
          entityId: ownerId,
          entityVersion: updated.version,
          action: 'reminder_preferences.updated',
          fields: changed,
        });
        return toPreferences(updated);
      });
    },

    async previewTimeZoneChange(timeZone) {
      const to = typeof timeZone === 'string' ? checkTimeZone(timeZone) : checkTimeZone('');
      if (isRuleError(to)) throw validationFailed({ timeZone: [to.error] });
      const { from, prefs } = await db.read(async (c) => ({
        from: await ownerZone(c, ownerId),
        prefs: toPreferences(await readRow(c, ownerId)),
      }));

      // The next delivery still ahead of now, on the new zone's calendar.
      const now = deps.now();
      const today = localDate(to, now);
      let next = resolveLocalTime(today, prefs.dateOnlyDeliveryTime, to);
      if (Date.parse(next.instant) <= now.getTime()) {
        next = resolveLocalTime(nextDay(today), prefs.dateOnlyDeliveryTime, to);
      }

      return {
        from,
        to,
        dateOnlyDeliveryTime: prefs.dateOnlyDeliveryTime,
        nextDateOnlyDelivery: next,
        observesDst: observesDst(to, Number(today.slice(0, 4))),
        moves: ['date-only', 'medication-following-zone'],
        stays: ['appointments', 'medication-fixed-zone'],
      };
    },

    async zonePrompt() {
      throw new Error('not implemented');
    },

    async declineZone() {
      throw new Error('not implemented');
    },
  };
}

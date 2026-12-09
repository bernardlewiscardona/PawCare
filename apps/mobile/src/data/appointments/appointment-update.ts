import {
  appointmentInterval,
  checkAppointmentDate,
  checkDate,
  checkDurationMinutes,
  checkTimeZone,
  isRuleError,
  normalizeAppointmentLocation,
  normalizeAppointmentNotes,
  normalizeAppointmentProvider,
  normalizeAppointmentTitle,
  normalizeProviderContact,
  type FieldErrors,
  type RuleError,
} from '@pawcare/core';
import { validationFailed } from '../errors';
import type { Appointment, UpdateAppointmentInput } from '../types';

const MINUTE = 60_000;

export type AppointmentField =
  | 'title'
  | 'providerName'
  | 'providerContact'
  | 'location'
  | 'notes'
  | 'startsAt'
  | 'endsAt'
  | 'timeZone';

const FIELD_ORDER: AppointmentField[] = [
  'title',
  'providerName',
  'providerContact',
  'location',
  'notes',
  'startsAt',
  'endsAt',
  'timeZone',
];

export interface AppointmentChanges {
  next: Pick<Appointment, AppointmentField>;
  /** Changed fields, in the order above (the change log's `fields`). */
  fields: AppointmentField[];
  /** A new start date, time or zone: the start had to be in the future, and reminders move. */
  startMoved: boolean;
}

/**
 * AP-03: merges an edit into the stored visit. A field counts as changed only when its normalized
 * value differs. Duration is a detail: it moves the end, never the start. Throws one
 * VALIDATION_FAILED listing every field error.
 */
export function mergeAppointmentUpdate(
  current: Appointment,
  dto: UpdateAppointmentInput,
  now: Date,
): AppointmentChanges {
  const errors: FieldErrors = {};
  const next: Pick<Appointment, AppointmentField> = {
    title: current.title,
    providerName: current.providerName,
    providerContact: current.providerContact,
    location: current.location,
    notes: current.notes,
    startsAt: current.startsAt,
    endsAt: current.endsAt,
    timeZone: current.timeZone,
  };
  const take = <T>(field: string, result: T | RuleError): T | undefined => {
    if (isRuleError(result)) {
      errors[field] = [result.error];
      return undefined;
    }
    return result;
  };
  const text = <K extends 'title' | 'providerName'>(
    field: K,
    value: string | undefined,
    rule: (v: string) => string | RuleError,
  ) => {
    if (value === undefined) return;
    const result = take(field, rule(value));
    if (result !== undefined) next[field] = result;
  };
  const optional = <K extends 'providerContact' | 'location' | 'notes'>(
    field: K,
    value: string | null | undefined,
    rule: (v: string) => string | null | RuleError,
  ) => {
    if (value === undefined) return;
    if (value === null) {
      next[field] = null;
      return;
    }
    const result = take(field, rule(value));
    if (result !== undefined) next[field] = result;
  };

  text('title', dto.title, normalizeAppointmentTitle);
  text('providerName', dto.providerName, normalizeAppointmentProvider);
  optional('providerContact', dto.providerContact, normalizeProviderContact);
  optional('location', dto.location, normalizeAppointmentLocation);
  optional('notes', dto.notes, normalizeAppointmentNotes);

  let duration: number | undefined = current.durationMinutes;
  if (dto.durationMinutes !== undefined) {
    duration = take('durationMinutes', checkDurationMinutes(dto.durationMinutes));
  }
  // The stored zone is never re-checked: a zone name the OS has since renamed stays editable.
  const zone =
    dto.timeZone === undefined || dto.timeZone === current.timeZone
      ? current.timeZone
      : take('timeZone', checkTimeZone(dto.timeZone));

  let startMoved = false;
  if (zone === undefined) {
    // Without a zone the start can't be placed, but a malformed date is still reported.
    if (dto.startDate !== undefined) take('startDate', checkDate(dto.startDate));
  } else {
    // An invalid length is reported once; the start is still checked with the stored length.
    const start = moveStart(current, dto, zone, duration ?? current.durationMinutes, now);
    if (isRuleError(start.result)) errors[start.field] = [start.result.error];
    else if (start.result !== null) {
      next.startsAt = start.result.startsAt;
      next.timeZone = zone;
      startMoved = true;
    }
  }
  if (duration !== undefined) {
    next.endsAt = new Date(Date.parse(next.startsAt) + duration * MINUTE).toISOString();
  }

  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return {
    next,
    fields: FIELD_ORDER.filter((field) => next[field] !== current[field]),
    startMoved,
  };
}

/**
 * The new start, or `null` when the start stays. The start moves when the local date, time or zone
 * differs from the stored ones, or when `repeated` picks the other instant of a future visit's
 * repeated time; a moved start must be in the future (a past date is reported on `startDate`, the
 * rest on `startTime`). A past visit that doesn't move ignores `repeated`.
 */
function moveStart(
  current: Appointment,
  dto: UpdateAppointmentInput,
  zone: string,
  duration: number,
  now: Date,
): { field: 'startDate' | 'startTime'; result: { startsAt: string } | RuleError | null } {
  const date = dto.startDate ?? current.localStartDate;
  const time = dto.startTime ?? current.localStartTime;
  const at = { date, time, repeated: dto.repeated };
  const sameLocal =
    date === current.localStartDate && time === current.localStartTime && zone === current.timeZone;
  if (sameLocal) {
    if (dto.repeated === undefined || Date.parse(current.startsAt) <= now.getTime()) {
      return { field: 'startTime', result: null };
    }
    const resolved = appointmentInterval(at, duration, zone, now);
    if (isRuleError(resolved)) return { field: 'startTime', result: resolved };
    return { field: 'startTime', result: resolved.startsAt === current.startsAt ? null : resolved };
  }
  const checkedDate = checkAppointmentDate(date, zone, now);
  if (isRuleError(checkedDate)) return { field: 'startDate', result: checkedDate };
  return { field: 'startTime', result: appointmentInterval(at, duration, zone, now) };
}

import {
  checkDurationMinutes,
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
  _now: Date,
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

  let duration = current.durationMinutes;
  if (dto.durationMinutes !== undefined) {
    const checked = take('durationMinutes', checkDurationMinutes(dto.durationMinutes));
    if (checked !== undefined) duration = checked;
  }
  next.endsAt = new Date(Date.parse(next.startsAt) + duration * MINUTE).toISOString();

  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return {
    next,
    fields: FIELD_ORDER.filter((field) => next[field] !== current[field]),
    startMoved: false,
  };
}

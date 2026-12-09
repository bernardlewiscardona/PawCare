import type { FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type { CreateAppointmentInput } from '../types';

const ALLOWED = [
  'petId',
  'title',
  'providerName',
  'providerContact',
  'location',
  'notes',
  'startDate',
  'startTime',
  'timeZone',
  'durationMinutes',
  'repeated',
  'confirmOverlap',
] as const;

/** Checks the shape of a create (types, allowed keys); the field rules run afterwards. */
export function parseCreateAppointmentInput(input: unknown): CreateAppointmentInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ALLOWED, errors);

  for (const field of ['petId', 'title', 'providerName', 'startDate', 'startTime', 'timeZone']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (record.durationMinutes === undefined) errors.durationMinutes = [REQUIRED];
  else if (typeof record.durationMinutes !== 'number') errors.durationMinutes = [INVALID];
  for (const field of ['providerContact', 'location', 'notes']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string')
      errors[field] = [INVALID];
  }
  // core's rules trust `repeated` at runtime, so only the two choices get through.
  if (
    record.repeated !== undefined &&
    record.repeated !== 'EARLIER' &&
    record.repeated !== 'LATER'
  ) {
    errors.repeated = [INVALID];
  }
  if (record.confirmOverlap !== undefined && typeof record.confirmOverlap !== 'boolean') {
    errors.confirmOverlap = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateAppointmentInput;
}

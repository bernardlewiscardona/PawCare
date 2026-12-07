import { RECURRENCES, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { CHOOSE_RECURRENCE, INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type { CreateCustomReminderInput } from '../types';

const ALLOWED = [
  'petId',
  'title',
  'startDate',
  'startTime',
  'repeated',
  'recurrence',
  'endsOn',
] as const;

/** Checks the shape of a create (types, allowed keys); the field rules run afterwards. */
export function parseCreateCustomReminderInput(input: unknown): CreateCustomReminderInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ALLOWED, errors);

  for (const field of ['petId', 'title', 'startDate', 'startTime']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (record.recurrence === undefined) errors.recurrence = [REQUIRED];
  else if (!(RECURRENCES as readonly unknown[]).includes(record.recurrence)) {
    errors.recurrence = [CHOOSE_RECURRENCE];
  }
  // core's rules trust `repeated` at runtime, so only the two choices get through.
  if (
    record.repeated !== undefined &&
    record.repeated !== 'EARLIER' &&
    record.repeated !== 'LATER'
  ) {
    errors.repeated = [INVALID];
  }
  if (record.endsOn !== undefined && record.endsOn !== null && typeof record.endsOn !== 'string') {
    errors.endsOn = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateCustomReminderInput;
}

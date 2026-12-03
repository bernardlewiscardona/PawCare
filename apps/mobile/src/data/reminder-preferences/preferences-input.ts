import { MAX_INT4, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { INVALID, VERSION, asRecord, rejectUnknown } from '../shape';
import type { UpdateReminderPreferencesInput } from '../types';

const ALLOWED = [
  'version',
  'pushEnabled',
  'appointmentLeadMinutes',
  'vaccineLeadDays',
  'dateOnlyDeliveryTime',
] as const;

/** Checks the shape of an update (types, allowed keys); the field rules run afterwards. */
export function parseUpdateReminderPreferencesInput(
  input: unknown,
): UpdateReminderPreferencesInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ALLOWED, errors);

  const { version, pushEnabled, appointmentLeadMinutes, vaccineLeadDays, dateOnlyDeliveryTime } =
    record;
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > MAX_INT4) {
    errors.version = [VERSION];
  }
  const check = (field: string, value: unknown, type: 'boolean' | 'number' | 'string') => {
    if (value !== undefined && typeof value !== type) errors[field] = [INVALID];
  };
  check('pushEnabled', pushEnabled, 'boolean');
  check('appointmentLeadMinutes', appointmentLeadMinutes, 'number');
  check('vaccineLeadDays', vaccineLeadDays, 'number');
  check('dateOnlyDeliveryTime', dateOnlyDeliveryTime, 'string');
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdateReminderPreferencesInput;
}

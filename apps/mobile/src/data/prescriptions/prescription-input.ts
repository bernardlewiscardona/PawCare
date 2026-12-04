import { SCHEDULE_MODES, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type { CreatePrescriptionInput } from '../types';

const ALLOWED = [
  'petId',
  'medicationName',
  'doseInstructions',
  'prescriberName',
  'startsOn',
  'endsOn',
  'scheduleMode',
  'dailyTimes',
  'confirmBeforeBirth',
] as const;

/** Checks the shape of a create (types, allowed keys); the field rules run afterwards. */
export function parseCreatePrescriptionInput(input: unknown): CreatePrescriptionInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ALLOWED, errors);

  for (const field of ['petId', 'medicationName', 'doseInstructions', 'startsOn', 'scheduleMode']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (
    typeof record.scheduleMode === 'string' &&
    !(SCHEDULE_MODES as readonly string[]).includes(record.scheduleMode)
  ) {
    errors.scheduleMode = [INVALID];
  }
  for (const field of ['prescriberName', 'endsOn']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  const times = record.dailyTimes;
  if (times !== undefined && !(Array.isArray(times) && times.every((t) => typeof t === 'string'))) {
    errors.dailyTimes = [INVALID];
  }
  if (record.confirmBeforeBirth !== undefined && typeof record.confirmBeforeBirth !== 'boolean') {
    errors.confirmBeforeBirth = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreatePrescriptionInput;
}

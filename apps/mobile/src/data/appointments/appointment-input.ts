import type { FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { checkIdAndVersion } from '../medical/medical-input';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type {
  CancelAppointmentInput,
  CreateAppointmentInput,
  RecordAppointmentOutcomeInput,
  UpdateAppointmentInput,
} from '../types';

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

const TEXT_FIELDS = ['title', 'providerName', 'startDate', 'startTime', 'timeZone'] as const;

/** The checks a create and an update share, for the keys that are present. */
function checkOptionalShapes(record: Record<string, unknown>, errors: FieldErrors): void {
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
}

/** Checks the shape of a create (types, allowed keys); the field rules run afterwards. */
export function parseCreateAppointmentInput(input: unknown): CreateAppointmentInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ALLOWED, errors);

  for (const field of ['petId', ...TEXT_FIELDS]) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (record.durationMinutes === undefined) errors.durationMinutes = [REQUIRED];
  else if (typeof record.durationMinutes !== 'number') errors.durationMinutes = [INVALID];
  checkOptionalShapes(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateAppointmentInput;
}

/**
 * Checks the shape of an update (AP-03): `id`, `version`, and any create field but `petId` (the
 * pet can't change). `title` and `providerName` can't be null; the field rules run afterwards.
 */
export function parseUpdateAppointmentInput(input: unknown): UpdateAppointmentInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', ...ALLOWED.filter((k) => k !== 'petId')], errors);
  checkIdAndVersion(record, errors);

  for (const field of TEXT_FIELDS) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (record.durationMinutes !== undefined && typeof record.durationMinutes !== 'number') {
    errors.durationMinutes = [INVALID];
  }
  checkOptionalShapes(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdateAppointmentInput;
}

/** Checks the shape of a cancel (AP-04): `id`, `version` and an optional `reason`. */
export function parseCancelAppointmentInput(input: unknown): CancelAppointmentInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'reason'], errors);
  checkIdAndVersion(record, errors);
  const { reason } = record;
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    errors.reason = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CancelAppointmentInput;
}

const OUTCOMES: readonly unknown[] = ['COMPLETED', 'MISSED'];

/** Checks the shape of an outcome (AP-05): `id`, `version` and `outcome` (Completed or Missed). */
export function parseRecordAppointmentOutcomeInput(input: unknown): RecordAppointmentOutcomeInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'outcome'], errors);
  checkIdAndVersion(record, errors);
  if (!OUTCOMES.includes(record.outcome)) errors.outcome = [INVALID];
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as RecordAppointmentOutcomeInput;
}

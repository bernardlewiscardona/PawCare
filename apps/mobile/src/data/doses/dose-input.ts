import { DOSE_LOG_STATUSES, MAX_INT4, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { INVALID, REQUIRED, VERSION, asRecord, rejectUnknown } from '../shape';
import type { CorrectDoseInput, LogDoseInput } from '../types';

const isStatus = (value: unknown) =>
  typeof value === 'string' && (DOSE_LOG_STATUSES as readonly string[]).includes(value);

/** Checks the shape of a log (types, allowed keys); the note rule runs in the repository. */
export function parseLogDoseInput(input: unknown): LogDoseInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['doseId', 'status', 'note'], errors);
  if (typeof record.doseId !== 'string') errors.doseId = [INVALID];
  if (record.status === undefined) errors.status = [REQUIRED];
  else if (!isStatus(record.status)) errors.status = [INVALID];
  if (record.note !== undefined && typeof record.note !== 'string') errors.note = [INVALID];
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as LogDoseInput;
}

/** Checks the shape of a correction: the log's `version`, and `status` / `note` (`null` clears). */
export function parseCorrectDoseInput(input: unknown): CorrectDoseInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['doseId', 'version', 'status', 'note'], errors);
  if (typeof record.doseId !== 'string') errors.doseId = [INVALID];
  const { version } = record;
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > MAX_INT4) {
    errors.version = [VERSION];
  }
  if (record.status !== undefined && !isStatus(record.status)) errors.status = [INVALID];
  if (record.note !== undefined && record.note !== null && typeof record.note !== 'string') {
    errors.note = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CorrectDoseInput;
}

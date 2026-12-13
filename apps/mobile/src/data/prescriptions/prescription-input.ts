import { MAX_INT4, SCHEDULE_MODES, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { checkIdAndVersion } from '../medical/medical-input';
import { INVALID, REQUIRED, VERSION, asRecord, rejectUnknown } from '../shape';
import type {
  CreatePrescriptionInput,
  StopPrescriptionInput,
  UpdatePrescriptionInput,
  VoidPrescriptionInput,
} from '../types';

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
  'inventoryItemId',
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
  for (const field of ['prescriberName', 'endsOn', 'inventoryItemId']) {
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

/**
 * Checks the shape of a stop (VC-03): `id`, the record's `version`, and an optional `at` whose
 * date and time are strings and whose `repeated` is `EARLIER` or `LATER`. The rules on `at` itself
 * (not in the future, not before the start, clock changes) run in the repository.
 */
export function parseStopPrescriptionInput(input: unknown): StopPrescriptionInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'at'], errors);
  if (typeof record.id !== 'string') errors.id = [INVALID];
  const { version } = record;
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > MAX_INT4) {
    errors.version = [VERSION];
  }
  if (record.at !== undefined) {
    const at = record.at;
    const valid =
      typeof at === 'object' &&
      at !== null &&
      !Array.isArray(at) &&
      typeof (at as Record<string, unknown>).date === 'string' &&
      typeof (at as Record<string, unknown>).time === 'string' &&
      ((at as Record<string, unknown>).repeated === undefined ||
        (at as Record<string, unknown>).repeated === 'EARLIER' ||
        (at as Record<string, unknown>).repeated === 'LATER');
    if (!valid) errors.at = [INVALID];
    else rejectUnknown(at as Record<string, unknown>, ['date', 'time', 'repeated'], errors);
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as StopPrescriptionInput;
}

/** Checks the shape of a void (VC-02-EDIT); the reason's length rule runs afterwards. */
export function parseVoidPrescriptionInput(input: unknown): VoidPrescriptionInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'reason'], errors);
  checkIdAndVersion(record, errors);
  if (record.reason === undefined) errors.reason = [REQUIRED];
  else if (typeof record.reason !== 'string') errors.reason = [INVALID];
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as VoidPrescriptionInput;
}

/**
 * Checks the shape of an update (VC-02-EDIT). `null` clears `prescriberName`, `endsOn` and the
 * supply link `inventoryItemId` (IN-03-RX); `stoppedAt` accepts only `null` (undo a Stop). The
 * other fields can't be null, and the pet can't change. The field rules run in the repository
 * against the merged record.
 */
export function parseUpdatePrescriptionInput(input: unknown): UpdatePrescriptionInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(
    record,
    ['id', 'version', ...ALLOWED.filter((k) => k !== 'petId'), 'stoppedAt'],
    errors,
  );
  checkIdAndVersion(record, errors);
  for (const field of ['medicationName', 'doseInstructions', 'startsOn', 'scheduleMode']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (
    typeof record.scheduleMode === 'string' &&
    !(SCHEDULE_MODES as readonly string[]).includes(record.scheduleMode)
  ) {
    errors.scheduleMode = [INVALID];
  }
  for (const field of ['prescriberName', 'endsOn']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      errors[field] = [INVALID];
    }
  }
  const times = record.dailyTimes;
  if (times !== undefined && !(Array.isArray(times) && times.every((t) => typeof t === 'string'))) {
    errors.dailyTimes = [INVALID];
  }
  if (record.stoppedAt !== undefined && record.stoppedAt !== null) errors.stoppedAt = [INVALID];
  const item = record.inventoryItemId;
  if (item !== undefined && item !== null && typeof item !== 'string') {
    errors.inventoryItemId = [INVALID];
  }
  if (record.confirmBeforeBirth !== undefined && typeof record.confirmBeforeBirth !== 'boolean') {
    errors.confirmBeforeBirth = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdatePrescriptionInput;
}

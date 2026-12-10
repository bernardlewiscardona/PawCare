import { MAX_INT4, MEDICAL_EVENT_TYPES, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { CHOOSE_EVENT_TYPE, INVALID, REQUIRED, VERSION, asRecord, rejectUnknown } from '../shape';
import type {
  CreateMedicalEventInput,
  UpdateMedicalEventInput,
  VoidMedicalEventInput,
} from '../types';

const ALLOWED = [
  'petId',
  'eventType',
  'title',
  'occurrenceDate',
  'notes',
  'providerName',
  'confirmBeforeBirth',
] as const;

/** Checks the shape of a create (types, allowed keys); the field rules run afterwards. */
export function parseCreateMedicalEventInput(input: unknown): CreateMedicalEventInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  // `appointmentId` is set once, at creation (AP-05); `update` refuses it.
  rejectUnknown(record, [...ALLOWED, 'appointmentId'], errors);

  for (const field of ['petId', 'title', 'occurrenceDate']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (!(MEDICAL_EVENT_TYPES as readonly unknown[]).includes(record.eventType)) {
    errors.eventType = [CHOOSE_EVENT_TYPE];
  }
  for (const field of ['notes', 'providerName']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  if (record.confirmBeforeBirth !== undefined && typeof record.confirmBeforeBirth !== 'boolean') {
    errors.confirmBeforeBirth = [INVALID];
  }
  if (record.appointmentId !== undefined && typeof record.appointmentId !== 'string') {
    errors.appointmentId = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateMedicalEventInput;
}

/** `id` and `version`, shared by update and void. A string `id` that isn't a UUID is `NOT_FOUND` later. */
export function checkIdAndVersion(record: Record<string, unknown>, errors: FieldErrors): void {
  if (typeof record.id !== 'string') errors.id = [INVALID];
  const { version } = record;
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > MAX_INT4) {
    errors.version = [VERSION];
  }
}

/**
 * Checks the shape of an update (MR-04). `null` clears `notes` or `providerName`; `eventType`,
 * `title` and `occurrenceDate` can't be null. The pet can't change.
 */
export function parseUpdateMedicalEventInput(input: unknown): UpdateMedicalEventInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', ...ALLOWED.filter((k) => k !== 'petId')], errors);
  checkIdAndVersion(record, errors);

  if (
    record.eventType !== undefined &&
    !(MEDICAL_EVENT_TYPES as readonly unknown[]).includes(record.eventType)
  ) {
    errors.eventType = [CHOOSE_EVENT_TYPE];
  }
  for (const field of ['title', 'occurrenceDate']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  for (const field of ['notes', 'providerName']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string')
      errors[field] = [INVALID];
  }
  if (record.confirmBeforeBirth !== undefined && typeof record.confirmBeforeBirth !== 'boolean') {
    errors.confirmBeforeBirth = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdateMedicalEventInput;
}

/** Checks the shape of a void (MR-04); the reason's length rule runs afterwards. */
export function parseVoidMedicalEventInput(input: unknown): VoidMedicalEventInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'reason'], errors);
  checkIdAndVersion(record, errors);
  if (record.reason === undefined) errors.reason = [REQUIRED];
  else if (typeof record.reason !== 'string') errors.reason = [INVALID];
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as VoidMedicalEventInput;
}

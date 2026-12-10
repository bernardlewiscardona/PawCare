import type { FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { checkIdAndVersion } from '../medical/medical-input';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type {
  CreateVaccinationInput,
  UpdateVaccinationInput,
  VoidVaccinationInput,
} from '../types';

const ALLOWED = [
  'petId',
  'vaccineName',
  'administeredOn',
  'providerName',
  'batchLabel',
  'nextDueOn',
  'fulfillsDueItemId',
  'confirmSimilar',
  'confirmBeforeBirth',
] as const;

/** Checks the shape of a create (types, allowed keys); the field rules run afterwards. */
export function parseCreateVaccinationInput(input: unknown): CreateVaccinationInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ALLOWED, errors);

  for (const field of ['petId', 'vaccineName', 'administeredOn']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  for (const field of ['providerName', 'batchLabel', 'nextDueOn']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  // A string that is not a UUID is simply an unknown due date (`NOT_FOUND` in the repository).
  if (record.fulfillsDueItemId !== undefined && typeof record.fulfillsDueItemId !== 'string') {
    errors.fulfillsDueItemId = [INVALID];
  }
  for (const field of ['confirmSimilar', 'confirmBeforeBirth']) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean')
      errors[field] = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateVaccinationInput;
}

/** Checks the shape of a void (VC-01-EDIT); the reason's length rule runs afterwards. */
export function parseVoidVaccinationInput(input: unknown): VoidVaccinationInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'reason'], errors);
  checkIdAndVersion(record, errors);
  if (record.reason === undefined) errors.reason = [REQUIRED];
  else if (typeof record.reason !== 'string') errors.reason = [INVALID];
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as VoidVaccinationInput;
}

/**
 * Checks the shape of an update (VC-01-EDIT). `null` clears `providerName`, `batchLabel`,
 * `nextDueOn` and `fulfillsDueItemId`; `vaccineName` and `administeredOn` can't be null. The pet
 * can't change.
 */
export function parseUpdateVaccinationInput(input: unknown): UpdateVaccinationInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', ...ALLOWED.filter((k) => k !== 'petId')], errors);
  checkIdAndVersion(record, errors);
  for (const field of ['vaccineName', 'administeredOn']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  for (const field of ['providerName', 'batchLabel', 'nextDueOn', 'fulfillsDueItemId']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      errors[field] = [INVALID];
    }
  }
  for (const field of ['confirmSimilar', 'confirmBeforeBirth']) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean')
      errors[field] = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdateVaccinationInput;
}

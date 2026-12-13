import type { FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { checkIdAndVersion } from '../medical/medical-input';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type { CreateInventoryItemInput, RestockInput, UpdateInventoryItemInput } from '../types';

function checkPetIds(record: Record<string, unknown>, errors: FieldErrors): void {
  const { petIds } = record;
  if (petIds === undefined) return;
  if (!Array.isArray(petIds) || !petIds.every((id) => typeof id === 'string')) {
    errors.petIds = [INVALID];
  }
}

function checkQuantity(record: Record<string, unknown>, field: string, errors: FieldErrors): void {
  const value = record[field];
  if (value !== undefined && typeof value !== 'string' && typeof value !== 'number') {
    errors[field] = [INVALID];
  }
}

/**
 * Checks the shape of a create (types, allowed keys); category, unit, name and quantity rules run
 * afterwards, so an unknown category is a field error, not a shape error.
 */
export function parseCreateInventoryItemInput(input: unknown): CreateInventoryItemInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['name', 'category', 'unit', 'initialQuantity', 'petIds'], errors);
  for (const field of ['name', 'category', 'unit']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  checkQuantity(record, 'initialQuantity', errors);
  checkPetIds(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateInventoryItemInput;
}

/** The shape of an update. The opening quantity belongs to the ledger, so it is not allowed. */
export function parseUpdateInventoryItemInput(input: unknown): UpdateInventoryItemInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'name', 'category', 'unit', 'petIds'], errors);
  checkIdAndVersion(record, errors);
  for (const field of ['name', 'category', 'unit']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  checkPetIds(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdateInventoryItemInput;
}

/** The shape of a restock (IN-02); quantity, label and date rules run afterwards. */
export function parseRestockInput(input: unknown): RestockInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(
    record,
    ['itemId', 'quantity', 'batchLabel', 'expiresOn', 'confirmExpired'],
    errors,
  );
  if (record.itemId === undefined) errors.itemId = [REQUIRED];
  else if (typeof record.itemId !== 'string') errors.itemId = [INVALID];
  if (record.quantity === undefined) errors.quantity = [REQUIRED];
  else checkQuantity(record, 'quantity', errors);
  for (const field of ['batchLabel', 'expiresOn']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string')
      errors[field] = [INVALID];
  }
  if (record.confirmExpired !== undefined && typeof record.confirmExpired !== 'boolean') {
    errors.confirmExpired = [INVALID];
  }
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as RestockInput;
}

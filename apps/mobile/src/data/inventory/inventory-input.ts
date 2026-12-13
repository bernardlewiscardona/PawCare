import type { FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { checkIdAndVersion } from '../medical/medical-input';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type {
  AdjustStockInput,
  ArchiveInventoryItemInput,
  CreateInventoryItemInput,
  DisposeStockInput,
  RestockInput,
  ReverseStockInput,
  StockActivityQuery,
  UpdateInventoryItemInput,
  UseStockInput,
} from '../types';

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

/** IN-04: the threshold is a quantity or `null`; the lead a number (its values are field rules). */
function checkSettingsShape(record: Record<string, unknown>, errors: FieldErrors): void {
  const { lowStockThreshold, expiryLeadDays } = record;
  if (lowStockThreshold !== null) checkQuantity(record, 'lowStockThreshold', errors);
  if (expiryLeadDays !== undefined && typeof expiryLeadDays !== 'number') {
    errors.expiryLeadDays = [INVALID];
  }
}

/**
 * Checks the shape of a create (types, allowed keys); category, unit, name and quantity rules run
 * afterwards, so an unknown category is a field error, not a shape error.
 */
export function parseCreateInventoryItemInput(input: unknown): CreateInventoryItemInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(
    record,
    [
      'name',
      'category',
      'unit',
      'initialQuantity',
      'petIds',
      'lowStockThreshold',
      'expiryLeadDays',
    ],
    errors,
  );
  for (const field of ['name', 'category', 'unit']) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  checkQuantity(record, 'initialQuantity', errors);
  checkPetIds(record, errors);
  checkSettingsShape(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as CreateInventoryItemInput;
}

/** The shape of an update. The opening quantity belongs to the ledger, so it is not allowed. */
export function parseUpdateInventoryItemInput(input: unknown): UpdateInventoryItemInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(
    record,
    ['id', 'version', 'name', 'category', 'unit', 'petIds', 'lowStockThreshold', 'expiryLeadDays'],
    errors,
  );
  checkIdAndVersion(record, errors);
  for (const field of ['name', 'category', 'unit']) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  checkPetIds(record, errors);
  checkSettingsShape(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UpdateInventoryItemInput;
}

/** The shape of an archive (IN-04): the item and the version last read. */
export function parseArchiveInventoryItemInput(input: unknown): ArchiveInventoryItemInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version'], errors);
  checkIdAndVersion(record, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as ArchiveInventoryItemInput;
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

/** The `required` keys must be strings (missing → `REQUIRED`); the `optional` ones too, if sent. */
function checkStrings(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  errors: FieldErrors,
): void {
  for (const field of required) {
    if (record[field] === undefined) errors[field] = [REQUIRED];
    else if (typeof record[field] !== 'string') errors[field] = [INVALID];
  }
  for (const field of optional) {
    if (record[field] !== undefined && typeof record[field] !== 'string') errors[field] = [INVALID];
  }
}

/** The shape of a use (IN-03); quantity, batch, pet and prescription rules run afterwards. */
export function parseUseStockInput(input: unknown): UseStockInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['itemId', 'quantity', 'batchId', 'petId', 'prescriptionId'], errors);
  checkStrings(record, ['itemId'], ['batchId', 'petId', 'prescriptionId'], errors);
  if (record.quantity === undefined) errors.quantity = [REQUIRED];
  else checkQuantity(record, 'quantity', errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as UseStockInput;
}

/** The shape shared by dispose and adjust: item, batch, an amount field and a reason. */
function parseBatchChange(input: unknown, amount: 'quantity' | 'change'): Record<string, unknown> {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['itemId', 'batchId', amount, 'reason'], errors);
  checkStrings(record, ['itemId', 'batchId', 'reason'], [], errors);
  if (record[amount] === undefined) errors[amount] = [REQUIRED];
  else checkQuantity(record, amount, errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record;
}

/** The shape of a disposal (IN-03); quantity and reason rules run afterwards. */
export function parseDisposeStockInput(input: unknown): DisposeStockInput {
  return parseBatchChange(input, 'quantity') as unknown as DisposeStockInput;
}

/** The shape of an adjustment (IN-03); change and reason rules run afterwards. */
export function parseAdjustStockInput(input: unknown): AdjustStockInput {
  return parseBatchChange(input, 'change') as unknown as AdjustStockInput;
}

/** The shape of an activity query (IN-03); `limit` and `cursor` are checked by `parsePageQuery`. */
export function parseStockActivityQuery(input: unknown): StockActivityQuery {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['itemId', 'limit', 'cursor'], errors);
  checkStrings(record, ['itemId'], [], errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as StockActivityQuery;
}

/** The shape of a reversal (IN-03). */
export function parseReverseStockInput(input: unknown): ReverseStockInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['itemId', 'transactionId'], errors);
  checkStrings(record, ['itemId', 'transactionId'], [], errors);
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as ReverseStockInput;
}

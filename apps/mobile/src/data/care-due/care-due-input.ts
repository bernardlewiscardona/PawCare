import type { FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { INVALID, asRecord, rejectUnknown } from '../shape';

export interface CareDueQuery {
  petId?: string;
  limit?: number;
  cursor?: string;
}

/**
 * Checks the shape of a Care Due query (allowed keys, types). The page rules (`limit` range,
 * cursor form) run in `parsePageQuery`; an unusable `petId` is answered as not found.
 */
export function parseCareDueQuery(input: unknown): CareDueQuery {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['petId', 'limit', 'cursor'], errors);
  if (record.petId !== undefined && typeof record.petId !== 'string') errors.petId = [INVALID];
  if (record.limit !== undefined && typeof record.limit !== 'number') errors.limit = [INVALID];
  if (record.cursor !== undefined && typeof record.cursor !== 'string') errors.cursor = [INVALID];
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as CareDueQuery;
}

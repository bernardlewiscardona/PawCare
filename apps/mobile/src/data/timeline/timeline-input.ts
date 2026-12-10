import { checkDate, isRuleError, type FieldErrors } from '@pawcare/core';
import { DataError, validationFailed } from '../errors';
import { parsePageQuery } from '../paging';
import { INVALID, REQUIRED, asRecord, rejectUnknown } from '../shape';
import type { TimelineKind, TimelineQuery } from '../types';

export const KIND_MESSAGE = 'Choose Medical, Vaccine, Prescription or Visit.';
export const RANGE_MESSAGE = "The end date can't be before the start date.";

const KINDS: readonly TimelineKind[] = ['MEDICAL', 'VACCINE', 'PRESCRIPTION', 'APPOINTMENT'];
const KEYS = ['petId', 'kind', 'from', 'to', 'includeVoided', 'limit', 'cursor'] as const;

/** The error for a value that isn't a real `YYYY-MM-DD` date, or `undefined`. */
function dateError(value: unknown): string | undefined {
  const checked = checkDate(typeof value === 'string' ? value : '');
  return isRuleError(checked) ? checked.error : undefined;
}

/**
 * Checks a timeline query: every failure in one `VALIDATION_FAILED`, the page rules
 * (`parsePageQuery`) included. A `petId` string of the wrong form passes here and is answered as
 * not found by the repository.
 */
export function parseTimelineQuery(input: unknown): TimelineQuery & { includeVoided: boolean } {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, KEYS, errors);

  if (record.petId === undefined) errors.petId = [REQUIRED];
  else if (typeof record.petId !== 'string') errors.petId = [INVALID];

  if (record.kind !== undefined && !KINDS.includes(record.kind as TimelineKind)) {
    errors.kind = [KIND_MESSAGE];
  }

  const fromError = record.from === undefined ? undefined : dateError(record.from);
  const toError = record.to === undefined ? undefined : dateError(record.to);
  if (fromError) errors.from = [fromError];
  if (toError) errors.to = [toError];
  if (
    record.from !== undefined &&
    record.to !== undefined &&
    !fromError &&
    !toError &&
    (record.to as string) < (record.from as string)
  ) {
    errors.to = [RANGE_MESSAGE];
  }

  if (record.includeVoided !== undefined && typeof record.includeVoided !== 'boolean') {
    errors.includeVoided = [INVALID];
  }

  // Wrong types are reported here; the range and cursor form are parsePageQuery's.
  if (record.limit !== undefined && typeof record.limit !== 'number') errors.limit = [INVALID];
  if (record.cursor !== undefined && typeof record.cursor !== 'string') errors.cursor = [INVALID];
  try {
    parsePageQuery({
      limit: typeof record.limit === 'number' ? record.limit : undefined,
      cursor: typeof record.cursor === 'string' ? record.cursor : undefined,
    });
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    Object.assign(errors, (error.details as { fields: FieldErrors }).fields);
  }

  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return { ...(record as unknown as TimelineQuery), includeVoided: record.includeVoided === true };
}

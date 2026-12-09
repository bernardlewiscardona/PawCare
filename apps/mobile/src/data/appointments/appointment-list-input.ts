import { PAGE_LIMIT, checkDate, isRuleError, type FieldErrors } from '@pawcare/core';
import { DataError, validationFailed } from '../errors';
import { parsePageQuery } from '../paging';
import { INVALID, NOT_ALLOWED, REQUIRED, asRecord, rejectUnknown } from '../shape';
import { RANGE_MESSAGE } from '../timeline/timeline-input';
import type { AppointmentHistoryStatus, AppointmentListQuery, AppointmentView } from '../types';

export const VIEW_MESSAGE = 'Choose Upcoming, Needs Update or History.';
export const HISTORY_STATUS_MESSAGE = 'Choose Completed, Canceled or Missed.';

const VIEWS: readonly AppointmentView[] = ['UPCOMING', 'NEEDS_UPDATE', 'HISTORY'];
const HISTORY_STATUSES: readonly AppointmentHistoryStatus[] = ['COMPLETED', 'CANCELED', 'MISSED'];
const KEYS = ['view', 'petId', 'status', 'from', 'to', 'limit', 'cursor'] as const;

/** The error for a value that isn't a real `YYYY-MM-DD` date, or `undefined`. */
function dateError(value: unknown): string | undefined {
  const checked = checkDate(typeof value === 'string' ? value : '');
  return isRuleError(checked) ? checked.error : undefined;
}

/**
 * Checks an appointment list query: every failure in one `VALIDATION_FAILED`, the page rules
 * (`parsePageQuery`) included. `status`, `from` and `to` belong to HISTORY only. A `petId` string
 * of the wrong form passes here and is answered as not found by the repository.
 */
export function parseAppointmentListQuery(
  input: unknown,
): AppointmentListQuery & { limit: number } {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, KEYS, errors);

  if (record.view === undefined) errors.view = [REQUIRED];
  else if (!VIEWS.includes(record.view as AppointmentView)) errors.view = [VIEW_MESSAGE];
  // An unknown view refuses nothing more: the filters it would allow aren't known.
  const history = record.view === 'HISTORY' || errors.view !== undefined;

  if (record.petId !== undefined && typeof record.petId !== 'string') errors.petId = [INVALID];

  if (record.status !== undefined) {
    if (!history) errors.status = [NOT_ALLOWED];
    else if (!HISTORY_STATUSES.includes(record.status as AppointmentHistoryStatus)) {
      errors.status = [HISTORY_STATUS_MESSAGE];
    }
  }

  for (const key of ['from', 'to'] as const) {
    if (record[key] === undefined) continue;
    const error = history ? dateError(record[key]) : NOT_ALLOWED;
    if (error) errors[key] = [error];
  }
  if (
    history &&
    typeof record.from === 'string' &&
    typeof record.to === 'string' &&
    !errors.from &&
    !errors.to &&
    record.to < record.from
  ) {
    errors.to = [RANGE_MESSAGE];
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
  return {
    ...(record as unknown as AppointmentListQuery),
    limit: (record.limit as number | undefined) ?? PAGE_LIMIT.default,
  };
}

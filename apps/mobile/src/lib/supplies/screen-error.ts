import { ErrorCode } from '@pawcare/core';
import { DataError } from '../../data/errors';

export const GENERIC_ERROR = 'Something went wrong. Try again.';

/** What a screen shows for a failed write. Never echoes values. */
export type ScreenError =
  | { kind: 'fields'; fields: Record<string, string> }
  | { kind: 'conflict'; message: string; current: unknown }
  | { kind: 'not-found' }
  | { kind: 'other'; message: string };

export function toScreenError(error: unknown): ScreenError {
  if (!(error instanceof DataError)) return { kind: 'other', message: GENERIC_ERROR };
  if (error.code === ErrorCode.NOT_FOUND) return { kind: 'not-found' };
  if (error.code === ErrorCode.CONFLICT) {
    const details = error.details as { current?: unknown } | null;
    return { kind: 'conflict', message: error.message, current: details?.current };
  }
  if (error.code === ErrorCode.VALIDATION_FAILED) {
    const details = error.details as { fields?: Record<string, string[]> } | null;
    const fields: Record<string, string> = {};
    for (const [field, messages] of Object.entries(details?.fields ?? {})) {
      if (messages[0] !== undefined) fields[field] = messages[0];
    }
    if (Object.keys(fields).length > 0) return { kind: 'fields', fields };
  }
  return { kind: 'other', message: GENERIC_ERROR };
}

export type LiveView<T> =
  | { state: 'loading' }
  | { state: 'not-found' }
  | { state: 'error' }
  | { state: 'ready'; data: T; refreshFailed: boolean };

/** A live read as a screen state: data already shown stays while it re-reads or a refresh fails. */
export function liveView<T>(live: {
  data: T | undefined;
  error: DataError | undefined;
  loading: boolean;
}): LiveView<T> {
  if (live.error?.code === ErrorCode.NOT_FOUND) return { state: 'not-found' };
  if (live.data !== undefined) {
    return { state: 'ready', data: live.data, refreshFailed: live.error !== undefined };
  }
  if (live.error !== undefined) return { state: 'error' };
  return { state: 'loading' };
}

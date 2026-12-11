import { MAX_INT4, type FieldErrors } from '@pawcare/core';
import { validationFailed } from '../errors';
import { INVALID, VERSION, asRecord, rejectUnknown } from '../shape';
import type { AttachInput, RemoveAttachmentInput, RetryAttachmentInput } from '../types';

function requireString(record: Record<string, unknown>, field: string, errors: FieldErrors): void {
  if (typeof record[field] !== 'string') errors[field] = [INVALID];
}

function checkIdAndVersion(record: Record<string, unknown>, errors: FieldErrors): void {
  requireString(record, 'id', errors);
  const { version } = record;
  if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > MAX_INT4) {
    errors.version = [VERSION];
  }
}

function done<T>(record: Record<string, unknown>, errors: FieldErrors): T {
  if (Object.keys(errors).length > 0) throw validationFailed(errors);
  return record as unknown as T;
}

/** Checks the shape of an attach (MR-02); the name rule runs afterwards. */
export function parseAttachInput(input: unknown): AttachInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['recordId', 'sourceUri', 'name'], errors);
  for (const field of ['recordId', 'sourceUri', 'name']) requireString(record, field, errors);
  return done(record, errors);
}

export function parseRetryAttachmentInput(input: unknown): RetryAttachmentInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version', 'sourceUri', 'name'], errors);
  checkIdAndVersion(record, errors);
  requireString(record, 'sourceUri', errors);
  if (record.name !== undefined) requireString(record, 'name', errors);
  return done(record, errors);
}

export function parseRemoveAttachmentInput(input: unknown): RemoveAttachmentInput {
  const record = asRecord(input);
  const errors: FieldErrors = {};
  rejectUnknown(record, ['id', 'version'], errors);
  checkIdAndVersion(record, errors);
  return done(record, errors);
}

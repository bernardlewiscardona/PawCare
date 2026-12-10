import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { KIND_MESSAGE, RANGE_MESSAGE, parseTimelineQuery } from './timeline-input';

const PET = '01900000-0000-7000-8000-000000000001';
const CURSOR = '01900000-0000-7000-8000-000000000002';

function fieldsOf(input: unknown): Record<string, string[]> {
  try {
    parseTimelineQuery(input);
  } catch (error) {
    expect(error).toBeInstanceOf(DataError);
    expect((error as DataError).code).toBe(ErrorCode.VALIDATION_FAILED);
    return ((error as DataError).details as { fields: Record<string, string[]> }).fields;
  }
  throw new Error('expected VALIDATION_FAILED');
}

describe('parseTimelineQuery', () => {
  it('returns a valid full query as given', () => {
    const query = {
      petId: PET,
      kind: 'VACCINE' as const,
      from: '2026-11-01',
      to: '2026-11-30',
      includeVoided: true,
      limit: 50,
      cursor: CURSOR,
    };
    expect(parseTimelineQuery(query)).toEqual(query);
  });

  it('defaults includeVoided to false', () => {
    expect(parseTimelineQuery({ petId: PET })).toEqual({ petId: PET, includeVoided: false });
  });

  it.each(['MEDICAL', 'VACCINE', 'PRESCRIPTION', 'APPOINTMENT'])('accepts kind %s', (kind) => {
    expect(parseTimelineQuery({ petId: PET, kind }).kind).toBe(kind);
  });

  it.each(['medical', 'VISIT', 42])('rejects kind %s', (kind) => {
    expect(fieldsOf({ petId: PET, kind })).toEqual({ kind: [KIND_MESSAGE] });
  });

  it('names every kind in the kind message', () => {
    expect(KIND_MESSAGE).toBe('Choose Medical, Vaccine, Prescription or Visit.');
  });

  it.each(['2026-02-30', '2026-13-01', '7 Dec 2026', 20261207])('rejects the date %s', (date) => {
    expect(fieldsOf({ petId: PET, from: date, to: date })).toEqual({
      from: ['Enter a valid date.'],
      to: ['Enter a valid date.'],
    });
  });

  it('rejects an end date before the start date, on to', () => {
    expect(fieldsOf({ petId: PET, from: '2026-12-07', to: '2026-12-06' })).toEqual({
      to: [RANGE_MESSAGE],
    });
  });

  it('accepts a one-day range', () => {
    expect(parseTimelineQuery({ petId: PET, from: '2026-12-07', to: '2026-12-07' })).toMatchObject({
      from: '2026-12-07',
      to: '2026-12-07',
    });
  });

  it('rejects includeVoided that is not a boolean', () => {
    expect(fieldsOf({ petId: PET, includeVoided: 'yes' })).toEqual({ includeVoided: [INVALID] });
  });

  it('rejects a petId that is not a string', () => {
    expect(fieldsOf({ petId: 42 })).toEqual({ petId: [INVALID] });
  });

  it('requires petId', () => {
    expect(fieldsOf({})).toEqual({ petId: [REQUIRED] });
  });

  it('leaves a malformed petId string to the pet check (NOT_FOUND)', () => {
    expect(parseTimelineQuery({ petId: 'x' }).petId).toBe('x');
  });

  it.each([null, [], 'pet'])('treats %j as an empty query', (input) => {
    expect(fieldsOf(input)).toEqual({ petId: [REQUIRED] });
  });

  it('rejects unknown keys', () => {
    expect(fieldsOf({ petId: PET, extra: 1 })).toEqual({ extra: [NOT_ALLOWED] });
  });

  it('reports page and field failures together', () => {
    const fields = fieldsOf({ petId: PET, limit: 0, kind: 'X', cursor: 'nope' });
    expect(Object.keys(fields).sort()).toEqual(['cursor', 'kind', 'limit']);
  });

  it('rejects limit and cursor of the wrong type', () => {
    expect(fieldsOf({ petId: PET, limit: '20', cursor: 7 })).toEqual({
      limit: [INVALID],
      cursor: [INVALID],
    });
  });
});

import { describe, expect, it } from 'vitest';
import { ErrorCode, checkDate, isRuleError } from '@pawcare/core';
import { DataError } from '../errors';
import { CURSOR_MESSAGE, PAGE_SIZE_MESSAGE } from '../paging';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { RANGE_MESSAGE } from '../timeline/timeline-input';
import {
  HISTORY_STATUS_MESSAGE,
  VIEW_MESSAGE,
  parseAppointmentListQuery,
} from './appointment-list-input';

function fieldsOf(input: unknown): Record<string, string[]> {
  try {
    parseAppointmentListQuery(input);
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    expect((e as DataError).code).toBe(ErrorCode.VALIDATION_FAILED);
    return ((e as DataError).details as { fields: Record<string, string[]> }).fields;
  }
  throw new Error('expected rejection');
}

const dateMessage = (value: string) => {
  const checked = checkDate(value);
  if (!isRuleError(checked)) throw new Error('expected a bad date');
  return checked.error;
};

describe('appointments: list query', () => {
  it('defaults the page size', () => {
    expect(parseAppointmentListQuery({ view: 'UPCOMING' })).toEqual({
      view: 'UPCOMING',
      limit: 20,
    });
  });

  it('keeps every History filter', () => {
    expect(
      parseAppointmentListQuery({
        view: 'HISTORY',
        petId: 'abc',
        status: 'CANCELED',
        from: '2026-03-01',
        to: '2026-03-01',
        limit: 5,
        cursor: '01900000-0000-7000-8000-000000000001',
      }),
    ).toEqual({
      view: 'HISTORY',
      petId: 'abc',
      status: 'CANCELED',
      from: '2026-03-01',
      to: '2026-03-01',
      limit: 5,
      cursor: '01900000-0000-7000-8000-000000000001',
    });
  });

  it('requires a known view', () => {
    expect(fieldsOf({})).toEqual({ view: [REQUIRED] });
    expect(fieldsOf({ view: 'PAST' })).toEqual({ view: [VIEW_MESSAGE] });
    expect(VIEW_MESSAGE).toBe('Choose Upcoming, Needs Update or History.');
  });

  it.each(['UPCOMING', 'NEEDS_UPDATE'])('refuses History filters in %s', (view) => {
    expect(fieldsOf({ view, status: 'COMPLETED', from: '2026-01-01', to: '2026-02-01' })).toEqual({
      status: [NOT_ALLOWED],
      from: [NOT_ALLOWED],
      to: [NOT_ALLOWED],
    });
  });

  it('allows only finished statuses in History', () => {
    expect(fieldsOf({ view: 'HISTORY', status: 'PLANNED' })).toEqual({
      status: [HISTORY_STATUS_MESSAGE],
    });
    expect(HISTORY_STATUS_MESSAGE).toBe('Choose Completed, Canceled or Missed.');
  });

  it('checks the dates and their order', () => {
    expect(fieldsOf({ view: 'HISTORY', from: '2026-02-30' })).toEqual({
      from: [dateMessage('2026-02-30')],
    });
    expect(fieldsOf({ view: 'HISTORY', to: 20260301 })).toEqual({ to: [dateMessage('')] });
    expect(fieldsOf({ view: 'HISTORY', from: '2026-03-02', to: '2026-03-01' })).toEqual({
      to: [RANGE_MESSAGE],
    });
  });

  it('leaves a petId of the wrong form to the repository', () => {
    expect(fieldsOf({ view: 'HISTORY', petId: 7 })).toEqual({ petId: [INVALID] });
    expect(parseAppointmentListQuery({ view: 'HISTORY', petId: 'abc' }).petId).toBe('abc');
  });

  it('checks the page', () => {
    expect(fieldsOf({ view: 'UPCOMING', limit: 0 })).toEqual({ limit: [PAGE_SIZE_MESSAGE] });
    expect(fieldsOf({ view: 'UPCOMING', limit: 101 })).toEqual({ limit: [PAGE_SIZE_MESSAGE] });
    expect(fieldsOf({ view: 'UPCOMING', limit: '5' })).toEqual({ limit: [INVALID] });
    expect(fieldsOf({ view: 'UPCOMING', cursor: 'x' })).toEqual({ cursor: [CURSOR_MESSAGE] });
    expect(fieldsOf({ view: 'UPCOMING', cursor: 3 })).toEqual({ cursor: [INVALID] });
  });

  it('refuses unknown keys', () => {
    expect(fieldsOf({ view: 'UPCOMING', extra: 1 })).toEqual({ extra: [NOT_ALLOWED] });
  });

  it('reports every failure together', () => {
    expect(fieldsOf({ view: 'SOON', limit: 500, extra: true })).toEqual({
      view: [VIEW_MESSAGE],
      limit: [PAGE_SIZE_MESSAGE],
      extra: [NOT_ALLOWED],
    });
  });

  it('refuses input that is not an object', () => {
    expect(() => parseAppointmentListQuery(null)).toThrow(DataError);
  });
});

import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../../data/errors';
import { GENERIC_ERROR, liveView, toScreenError } from './screen-error';

describe('toScreenError', () => {
  it('keeps the first message of each field', () => {
    const error = new DataError(ErrorCode.VALIDATION_FAILED, 'Request validation failed', {
      fields: { name: ['A', 'B'], lowStockThreshold: ['C'] },
    });
    expect(toScreenError(error)).toEqual({
      kind: 'fields',
      fields: { name: 'A', lowStockThreshold: 'C' },
    });
  });

  it('carries a conflict with the current state', () => {
    const current = { id: 'i1', version: 2 };
    expect(
      toScreenError(new DataError(ErrorCode.CONFLICT, 'Not enough stock.', { current })),
    ).toEqual({
      kind: 'conflict',
      message: 'Not enough stock.',
      current,
    });
  });

  it('knows not found', () => {
    expect(toScreenError(new DataError(ErrorCode.NOT_FOUND, 'Not found'))).toEqual({
      kind: 'not-found',
    });
  });

  it('gives one generic message for anything else', () => {
    expect(GENERIC_ERROR).toBe('Something went wrong. Try again.');
    expect(toScreenError(new Error('disk full'))).toEqual({
      kind: 'other',
      message: GENERIC_ERROR,
    });
    expect(toScreenError(new DataError(ErrorCode.INTERNAL_ERROR, 'Read failed'))).toEqual({
      kind: 'other',
      message: GENERIC_ERROR,
    });
  });
});

describe('liveView', () => {
  const failed = new DataError(ErrorCode.INTERNAL_ERROR, 'Read failed');
  const gone = new DataError(ErrorCode.NOT_FOUND, 'Not found');

  it('is loading until the first data', () => {
    expect(liveView({ data: undefined, error: undefined, loading: true })).toEqual({
      state: 'loading',
    });
  });

  it('keeps showing data while it re-reads', () => {
    expect(liveView({ data: 1, error: undefined, loading: true })).toEqual({
      state: 'ready',
      data: 1,
      refreshFailed: false,
    });
  });

  it('reports not found even after data', () => {
    expect(liveView({ data: 1, error: gone, loading: false })).toEqual({ state: 'not-found' });
  });

  it('is an error without data, and a failed refresh with it', () => {
    expect(liveView({ data: undefined, error: failed, loading: false })).toEqual({
      state: 'error',
    });
    expect(liveView({ data: 1, error: failed, loading: false })).toEqual({
      state: 'ready',
      data: 1,
      refreshFailed: true,
    });
  });
});

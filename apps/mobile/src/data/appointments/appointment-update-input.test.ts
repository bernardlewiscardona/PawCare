import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { parseUpdateMedicalEventInput } from '../medical/medical-input';
import { INVALID, NOT_ALLOWED } from '../shape';
import { parseUpdateAppointmentInput } from './appointment-input';

const ID = '01937a5e-7f00-7000-8000-000000000001';

function fieldErrors(run: () => unknown): Record<string, string[]> {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    expect((e as DataError).code).toBe(ErrorCode.VALIDATION_FAILED);
    return ((e as DataError).details as { fields: Record<string, string[]> }).fields;
  }
  throw new Error('expected a validation error');
}

describe('appointments: update input shape', () => {
  it('accepts id, version and any subset of fields', () => {
    const input = { id: ID, version: 1, notes: null, durationMinutes: 60 };
    expect(parseUpdateAppointmentInput(input)).toEqual(input);
  });

  it('requires id and version', () => {
    const medical = fieldErrors(() => parseUpdateMedicalEventInput({}));
    const fields = fieldErrors(() => parseUpdateAppointmentInput({}));
    expect(fields.id).toEqual(medical.id);
    expect(fields.version).toEqual(medical.version);
  });

  it('refuses petId and unknown keys', () => {
    const fields = fieldErrors(() =>
      parseUpdateAppointmentInput({ id: ID, version: 1, petId: 'x', status: 'CANCELED' }),
    );
    expect(fields).toEqual({ petId: [NOT_ALLOWED], status: [NOT_ALLOWED] });
  });

  it('refuses null title and providerName', () => {
    const fields = fieldErrors(() =>
      parseUpdateAppointmentInput({ id: ID, version: 1, title: null, providerName: null }),
    );
    expect(fields).toEqual({ title: [INVALID], providerName: [INVALID] });
  });

  it('refuses wrong types', () => {
    const fields = fieldErrors(() =>
      parseUpdateAppointmentInput({
        id: ID,
        version: 1,
        startDate: 5,
        durationMinutes: '45',
        location: 3,
        confirmOverlap: 'yes',
      }),
    );
    expect(fields).toEqual({
      startDate: [INVALID],
      durationMinutes: [INVALID],
      location: [INVALID],
      confirmOverlap: [INVALID],
    });
  });

  it('refuses repeated other than EARLIER or LATER', () => {
    const fields = fieldErrors(() =>
      parseUpdateAppointmentInput({ id: ID, version: 1, repeated: 'BOTH' }),
    );
    expect(fields).toEqual({ repeated: [INVALID] });
  });
});

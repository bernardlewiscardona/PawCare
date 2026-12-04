import { describe, expect, it } from 'vitest';
import {
  MAX_DAILY_TIMES,
  SCHEDULE_MODES,
  checkDailyTimes,
  checkEndDate,
  checkStartDate,
  normalizeDoseInstructions,
  normalizeMedicationName,
  normalizePrescriberName,
  prescriptionLifecycle,
} from './prescription-rules.js';

const NAME_ERROR = { error: 'Enter a medication name of 1–150 characters.' };
const INSTRUCTIONS_ERROR = {
  error: 'Enter the dose instructions from your vet (up to 2,000 characters).',
};
const PRESCRIBER_ERROR = { error: 'Enter a prescriber of up to 150 characters.' };
const DATE_ERROR = { error: 'Enter a valid date.' };
const END_ERROR = { error: "The end date can't be before the start date." };
const TIME_ERROR = { error: 'Enter a time between 00:00 and 23:59.' };
const NONE_ERROR = { error: 'Add at least one dose time for a daily schedule.' };
const ONCE_ERROR = { error: 'Each dose time can be used once.' };
const MAX_ERROR = { error: 'Add up to 24 dose times.' };
const ONLY_DAILY_ERROR = { error: 'Only a daily schedule has dose times.' };

describe('constants', () => {
  it('lists the schedule modes and the time cap', () => {
    expect(SCHEDULE_MODES).toEqual(['FIXED_DAILY', 'AS_NEEDED', 'MANUAL']);
    expect(MAX_DAILY_TIMES).toBe(24);
  });
});

describe('normalizeMedicationName', () => {
  it('trims', () => expect(normalizeMedicationName(' Apoquel 16 mg ')).toBe('Apoquel 16 mg'));
  it('needs 1–150 code points', () => {
    for (const value of ['', '   ', 'a'.repeat(151), '🐾'.repeat(151)]) {
      expect(normalizeMedicationName(value)).toEqual(NAME_ERROR);
    }
    expect(normalizeMedicationName('🐾'.repeat(150))).toBe('🐾'.repeat(150));
  });
});

describe('normalizeDoseInstructions', () => {
  it('trims the ends and keeps inner line breaks', () =>
    expect(normalizeDoseInstructions(' 1 tablet\nwith food ')).toBe('1 tablet\nwith food'));
  it('needs 1–2,000 code points', () => {
    for (const value of ['', ' \n ', 'a'.repeat(2001), '🐾'.repeat(2001)]) {
      expect(normalizeDoseInstructions(value)).toEqual(INSTRUCTIONS_ERROR);
    }
    expect(normalizeDoseInstructions('🐾'.repeat(2000))).toBe('🐾'.repeat(2000));
  });
});

describe('normalizePrescriberName', () => {
  it('stores a blank prescriber as null', () => expect(normalizePrescriberName('  ')).toBeNull());
  it('trims and allows up to 150 characters', () => {
    expect(normalizePrescriberName(' Dr Cruz ')).toBe('Dr Cruz');
    expect(normalizePrescriberName('a'.repeat(150))).toBe('a'.repeat(150));
    expect(normalizePrescriberName('a'.repeat(151))).toEqual(PRESCRIBER_ERROR);
  });
});

describe('checkStartDate', () => {
  it('accepts past and future dates', () => {
    expect(checkStartDate('1999-01-01')).toBe('1999-01-01');
    expect(checkStartDate('2030-06-01')).toBe('2030-06-01');
  });
  it('rejects a date that does not exist', () =>
    expect(checkStartDate('2026-02-30')).toEqual(DATE_ERROR));
});

describe('checkEndDate', () => {
  it('accepts the start date itself (a one-day prescription)', () =>
    expect(checkEndDate('2026-12-05', '2026-12-05')).toBe('2026-12-05'));
  it('rejects a day before the start', () =>
    expect(checkEndDate('2026-12-04', '2026-12-05')).toEqual(END_ERROR));
  it('rejects a malformed date', () => expect(checkEndDate('x', '2026-12-05')).toEqual(DATE_ERROR));
});

describe('checkDailyTimes', () => {
  const hours = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);

  it('returns a daily schedule ascending', () =>
    expect(checkDailyTimes('FIXED_DAILY', ['20:00', '08:00'])).toEqual(['08:00', '20:00']));
  it('does not change the input', () => {
    const input = ['20:00', '08:00'];
    checkDailyTimes('FIXED_DAILY', input);
    expect(input).toEqual(['20:00', '08:00']);
  });
  it('needs at least one time for a daily schedule', () =>
    expect(checkDailyTimes('FIXED_DAILY', [])).toEqual(NONE_ERROR));
  it('rejects a repeated time', () =>
    expect(checkDailyTimes('FIXED_DAILY', ['08:00', '08:00'])).toEqual(ONCE_ERROR));
  it('allows 24 times and rejects 25', () => {
    expect(checkDailyTimes('FIXED_DAILY', hours)).toEqual(hours);
    expect(checkDailyTimes('FIXED_DAILY', [...hours, '23:30'])).toEqual(MAX_ERROR);
  });
  it('rejects times outside HH:MM 00:00–23:59', () => {
    for (const time of ['24:00', '9:00', '08:00:00']) {
      expect(checkDailyTimes('FIXED_DAILY', [time])).toEqual(TIME_ERROR);
    }
  });
  it('reports a format error before the count and repeat checks', () => {
    expect(checkDailyTimes('FIXED_DAILY', ['9:00', '9:00'])).toEqual(TIME_ERROR);
    expect(checkDailyTimes('FIXED_DAILY', [...hours, '24:00'])).toEqual(TIME_ERROR);
  });
  it('gives As needed and Manual no times', () => {
    expect(checkDailyTimes('AS_NEEDED', [])).toEqual([]);
    expect(checkDailyTimes('MANUAL', [])).toEqual([]);
  });
  it('rejects times on an As needed or Manual schedule', () => {
    expect(checkDailyTimes('MANUAL', ['08:00'])).toEqual(ONLY_DAILY_ERROR);
    expect(checkDailyTimes('AS_NEEDED', ['08:00'])).toEqual(ONLY_DAILY_ERROR);
  });
});

describe('prescriptionLifecycle', () => {
  const today = '2026-12-05';
  it('is Planned before the start', () =>
    expect(prescriptionLifecycle({ startsOn: '2026-12-06', endsOn: null }, today)).toBe('PLANNED'));
  it('is Active from the start with no end', () =>
    expect(prescriptionLifecycle({ startsOn: '2026-12-05', endsOn: null }, today)).toBe('ACTIVE'));
  it('is Active on the end date (inclusive)', () =>
    expect(prescriptionLifecycle({ startsOn: '2026-12-01', endsOn: '2026-12-05' }, today)).toBe(
      'ACTIVE',
    ));
  it('is Ended after the end date', () =>
    expect(prescriptionLifecycle({ startsOn: '2026-12-01', endsOn: '2026-12-04' }, today)).toBe(
      'ENDED',
    ));
});

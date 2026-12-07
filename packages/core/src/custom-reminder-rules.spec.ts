import { describe, expect, it } from 'vitest';
import {
  RECURRENCES,
  checkReminderStart,
  customTriggers,
  nextCustomTrigger,
  normalizeReminderTitle,
  type CustomTiming,
} from './custom-reminder-rules.js';

const TITLE_ERROR = { error: 'Enter a title of 1–150 characters.' };
const FUTURE_ERROR = { error: 'Choose a time in the future.' };
const GAP_ERROR = {
  error: "This time doesn't exist on that date because the clocks changed. Choose another time.",
};
const TWICE_ERROR = {
  error: 'This time happens twice on that date. Choose the earlier or the later one.',
};
const NOW = new Date('2026-12-08T00:00:00Z');
const MNL = 'Asia/Manila';
const NY = 'America/New_York';

function daily(startsAtLocal: string, extra: Partial<CustomTiming> = {}): CustomTiming {
  return {
    startsAtLocal,
    repeatedTime: null,
    recurrence: 'DAILY',
    endsOn: null,
    timeZone: MNL,
    ...extra,
  };
}

describe('RECURRENCES', () => {
  it('lists one-off and daily', () => {
    expect(RECURRENCES).toEqual(['NONE', 'DAILY']);
  });
});

describe('normalizeReminderTitle', () => {
  it('trims', () => expect(normalizeReminderTitle('  Buy food ')).toBe('Buy food'));
  it('refuses blank', () => {
    expect(normalizeReminderTitle('')).toEqual(TITLE_ERROR);
    expect(normalizeReminderTitle('   ')).toEqual(TITLE_ERROR);
  });
  it('allows 150 and refuses 151', () => {
    expect(normalizeReminderTitle('a'.repeat(150))).toBe('a'.repeat(150));
    expect(normalizeReminderTitle('a'.repeat(151))).toEqual(TITLE_ERROR);
  });
});

describe('checkReminderStart', () => {
  it('returns the instant', () => {
    expect(checkReminderStart({ date: '2026-12-09', time: '07:00' }, MNL, NOW)).toEqual({
      instant: '2026-12-08T23:00:00.000Z',
      repeatedTime: null,
    });
  });
  it('refuses now and earlier', () => {
    // 08:00 Manila on the 8th is exactly now
    expect(checkReminderStart({ date: '2026-12-08', time: '08:00' }, MNL, NOW)).toEqual(
      FUTURE_ERROR,
    );
    expect(checkReminderStart({ date: '2026-12-07', time: '07:00' }, MNL, NOW)).toEqual(
      FUTURE_ERROR,
    );
  });
  it('refuses a bad date or time', () => {
    expect(checkReminderStart({ date: '2026-02-30', time: '07:00' }, MNL, NOW)).toEqual({
      error: 'Enter a valid date.',
    });
    expect(checkReminderStart({ date: '2026-12-09', time: '24:00' }, MNL, NOW)).toEqual({
      error: 'Enter a time between 00:00 and 23:59.',
    });
  });
  it('refuses a time in a clock gap', () => {
    expect(
      checkReminderStart({ date: '2026-03-08', time: '02:30' }, NY, new Date('2026-03-01Z')),
    ).toEqual(GAP_ERROR);
  });
  it('handles a time that happens twice', () => {
    const now = new Date('2026-10-01T00:00:00Z');
    const at = { date: '2026-11-01', time: '01:30' };
    expect(checkReminderStart(at, NY, now)).toEqual(TWICE_ERROR);
    expect(checkReminderStart({ ...at, repeated: 'LATER' }, NY, now)).toEqual({
      instant: '2026-11-01T06:30:00.000Z',
      repeatedTime: 'LATER',
    });
    expect(checkReminderStart({ ...at, repeated: 'EARLIER' }, NY, now)).toEqual({
      instant: '2026-11-01T05:30:00.000Z',
      repeatedTime: 'EARLIER',
    });
  });
  it('says future, not choose, when even the earlier time is past', () => {
    const now = new Date('2026-11-02T00:00:00Z');
    const at = { date: '2026-11-01', time: '01:30' };
    expect(checkReminderStart(at, NY, now)).toEqual(FUTURE_ERROR);
    expect(checkReminderStart({ ...at, repeated: 'LATER' }, NY, now)).toEqual(FUTURE_ERROR);
  });
  it('accepts LATER while ahead and refuses it once its instant has passed', () => {
    const now = new Date('2026-11-01T05:00:00Z');
    expect(
      checkReminderStart({ date: '2026-11-01', time: '01:30', repeated: 'LATER' }, NY, now),
    ).toEqual({ instant: '2026-11-01T06:30:00.000Z', repeatedTime: 'LATER' });
    expect(
      checkReminderStart(
        { date: '2026-11-01', time: '01:30', repeated: 'LATER' },
        NY,
        new Date('2026-11-01T06:30:00Z'),
      ),
    ).toEqual(FUTURE_ERROR);
  });
  it('ignores repeated for an unambiguous time', () => {
    expect(
      checkReminderStart({ date: '2026-12-09', time: '07:00', repeated: 'LATER' }, MNL, NOW),
    ).toEqual({ instant: '2026-12-08T23:00:00.000Z', repeatedTime: null });
  });
});

describe('checkReminderStart between the two instants', () => {
  // New York 2026-11-01 01:30 is 05:30Z (earlier) and 06:30Z (later); now is between them.
  const now = new Date('2026-11-01T05:45:00Z');
  const at = { date: '2026-11-01', time: '01:30' };
  it('accepts LATER', () => {
    expect(checkReminderStart({ ...at, repeated: 'LATER' }, NY, now)).toEqual({
      instant: '2026-11-01T06:30:00.000Z',
      repeatedTime: 'LATER',
    });
  });
  it('refuses EARLIER as past', () => {
    expect(checkReminderStart({ ...at, repeated: 'EARLIER' }, NY, now)).toEqual(FUTURE_ERROR);
  });
  it('asks to choose when no choice is made', () => {
    expect(checkReminderStart(at, NY, now)).toEqual(TWICE_ERROR);
  });
});

describe('customTriggers', () => {
  it('lists a daily run to its end date', () => {
    const t = customTriggers(
      daily('2026-12-09T07:00:00', { endsOn: '2026-12-11' }),
      '2026-12-01',
      '2026-12-31',
    );
    expect(t.map((x) => x.slot)).toEqual(['2026-12-09', '2026-12-10', '2026-12-11']);
    expect(t.map((x) => x.localDate)).toEqual(['2026-12-09', '2026-12-10', '2026-12-11']);
    expect(t[0]!.instant).toBe('2026-12-08T23:00:00.000Z');
    expect(t[0]!.expiresAt).toBe(t[1]!.instant);
    expect(t[2]!.expiresAt).toBeNull();
  });
  it('clips to the window and expires at the next day without an end', () => {
    const t = customTriggers(daily('2026-12-09T07:00:00'), '2026-12-10', '2026-12-11');
    expect(t.map((x) => x.slot)).toEqual(['2026-12-10', '2026-12-11']);
    expect(t[1]!.expiresAt).toBe('2026-12-11T23:00:00.000Z');
  });
  it('gives a one-off one trigger', () => {
    const t = customTriggers(
      daily('2026-12-09T07:00:00', { recurrence: 'NONE' }),
      '2026-12-01',
      '2026-12-31',
    );
    expect(t).toHaveLength(1);
    expect(t[0]!.slot).toBe('2026-12-09T07:00');
    expect(t[0]!.expiresAt).toBeNull();
    expect(
      customTriggers(
        daily('2026-12-09T07:00:00', { recurrence: 'NONE' }),
        '2026-12-10',
        '2026-12-31',
      ),
    ).toEqual([]);
  });
  it('shifts a daily time that falls in a gap', () => {
    const t = customTriggers(
      daily('2026-03-07T02:30:00', { timeZone: NY }),
      '2026-03-07',
      '2026-03-09',
    );
    expect(t[1]!.instant).toBe('2026-03-08T07:00:00.000Z');
  });
  it('uses the later instant only on the start date', () => {
    const t = customTriggers(
      daily('2026-11-01T01:30:00', { timeZone: NY, repeatedTime: 'LATER' }),
      '2026-11-01',
      '2026-11-02',
    );
    expect(t[0]!.instant).toBe('2026-11-01T06:30:00.000Z');
    const u = customTriggers(
      daily('2026-10-31T01:30:00', { timeZone: NY }),
      '2026-11-01',
      '2026-11-01',
    );
    expect(u).toHaveLength(1);
    expect(u[0]!.instant).toBe('2026-11-01T05:30:00.000Z');
  });
  it('one-off start in a gap after a zone move shifts forward', () => {
    const t = customTriggers(
      daily('2026-03-08T02:30:00', { recurrence: 'NONE', timeZone: NY }),
      '2026-03-08',
      '2026-03-08',
    );
    expect(t[0]!.instant).toBe('2026-03-08T07:00:00.000Z');
  });
});

describe('nextCustomTrigger', () => {
  const t = daily('2026-12-09T07:00:00');
  it('skips a trigger already past', () => {
    expect(nextCustomTrigger(t, new Date('2026-12-09T00:00:00Z'), new Set())!.slot).toBe(
      '2026-12-10',
    );
  });
  it('skips done slots', () => {
    expect(
      nextCustomTrigger(t, new Date('2026-12-08T22:00:00Z'), new Set(['2026-12-09']))!.slot,
    ).toBe('2026-12-10');
  });
  it('is null for a past one-off or a finished run', () => {
    const once = daily('2026-12-09T07:00:00', { recurrence: 'NONE' });
    expect(nextCustomTrigger(once, new Date('2026-12-09T00:00:00Z'), new Set())).toBeNull();
    const ended = daily('2026-12-09T07:00:00', { endsOn: '2026-12-10' });
    expect(nextCustomTrigger(ended, new Date('2026-12-11T00:00:00Z'), new Set())).toBeNull();
  });
});

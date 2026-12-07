import {
  addDays,
  nextDeliveryAt,
  nextLocalMidnight,
  observesDst,
  resolveLocalTime,
  sameClock,
  wallTimeFromParts,
  clockTimeFromParts,
  localClockTime,
} from './zone-time.js';

describe('addDays', () => {
  it('moves across month and year ends, forwards and back', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('nextDeliveryAt', () => {
  it("is today's time while it is still ahead, else tomorrow's", () => {
    expect(nextDeliveryAt('09:00', 'Asia/Manila', new Date('2026-12-03T00:59:00Z'))).toEqual({
      instant: '2026-12-03T01:00:00.000Z',
      adjustment: 'none',
    });
    expect(nextDeliveryAt('09:00', 'Asia/Manila', new Date('2026-12-03T01:00:00Z')).instant).toBe(
      '2026-12-04T01:00:00.000Z',
    );
  });
});

describe('nextLocalMidnight', () => {
  it("is the start of the zone's next day", () => {
    expect(nextLocalMidnight('Asia/Manila', new Date('2026-12-03T08:00:00Z'))).toBe(
      '2026-12-03T16:00:00.000Z',
    );
  });
});

describe('resolveLocalTime', () => {
  it('resolves an ordinary local time', () => {
    expect(resolveLocalTime('2026-06-01', '09:00', 'America/New_York')).toEqual({
      instant: '2026-06-01T13:00:00.000Z',
      adjustment: 'none',
    });
    expect(resolveLocalTime('2026-12-03', '09:00', 'Asia/Manila')).toEqual({
      instant: '2026-12-03T01:00:00.000Z',
      adjustment: 'none',
    });
  });

  it('has no later instant for a normal or shifted time', () => {
    expect(resolveLocalTime('2026-06-01', '09:00', 'America/New_York')).not.toHaveProperty('later');
    expect(resolveLocalTime('2026-03-08', '02:30', 'America/New_York')).not.toHaveProperty('later');
  });

  it('moves a time skipped by spring forward to the next valid time', () => {
    expect(resolveLocalTime('2026-03-08', '02:30', 'America/New_York')).toEqual({
      instant: '2026-03-08T07:00:00.000Z',
      adjustment: 'shifted',
    });
  });

  it('uses the first instant of a time repeated by fall back', () => {
    expect(resolveLocalTime('2026-11-01', '01:30', 'America/New_York')).toEqual({
      instant: '2026-11-01T05:30:00.000Z',
      adjustment: 'repeated',
      later: '2026-11-01T06:30:00.000Z',
    });
  });

  it('handles a 30-minute daylight-saving shift', () => {
    expect(resolveLocalTime('2026-10-04', '02:15', 'Australia/Lord_Howe')).toEqual({
      instant: '2026-10-03T15:30:00.000Z',
      adjustment: 'shifted',
    });
    expect(resolveLocalTime('2026-04-05', '01:45', 'Australia/Lord_Howe')).toEqual({
      instant: '2026-04-04T14:45:00.000Z',
      adjustment: 'repeated',
      later: '2026-04-04T15:15:00.000Z',
    });
  });
});

describe('observesDst', () => {
  it('is true for zones with clock changes in either hemisphere', () => {
    expect(observesDst('Europe/Malta', 2026)).toBe(true);
    expect(observesDst('Australia/Sydney', 2026)).toBe(true);
  });
  it('is false for a zone without clock changes', () => {
    expect(observesDst('Asia/Tokyo', 2026)).toBe(false);
  });
});

describe('sameClock', () => {
  const from = new Date('2026-12-03T08:00:00Z');
  it('treats an alias as the same clock', () =>
    expect(sameClock('Asia/Kolkata', 'Asia/Calcutta', from)).toBe(true));
  it('treats zones with identical offsets all year as the same clock', () => {
    expect(sameClock('Europe/Malta', 'Europe/Rome', from)).toBe(true);
    expect(sameClock('America/New_York', 'America/Toronto', from)).toBe(true);
  });
  it('tells apart zones with different offsets', () =>
    expect(sameClock('Europe/Malta', 'Europe/London', from)).toBe(false));
  it('tells apart zones that only match in winter', () =>
    expect(sameClock('Europe/London', 'Africa/Abidjan', from)).toBe(false));
});

describe('wallTimeFromParts', () => {
  const parts = (
    hour: string,
    extra: Intl.DateTimeFormatPart[] = [],
  ): Intl.DateTimeFormatPart[] => [
    { type: 'month', value: '12' },
    { type: 'literal', value: '/' },
    { type: 'day', value: '03' },
    { type: 'literal', value: '/' },
    { type: 'year', value: '2026' },
    { type: 'literal', value: ', ' },
    { type: 'hour', value: hour },
    { type: 'literal', value: ':' },
    { type: 'minute', value: '30' },
    ...extra,
  ];

  it('reads a 24-hour wall time', () =>
    expect(wallTimeFromParts(parts('14'))).toBe(Date.UTC(2026, 11, 3, 14, 30)));

  it('reads hour 24 (an engine using h24) as midnight of the same day', () =>
    expect(wallTimeFromParts(parts('24'))).toBe(Date.UTC(2026, 11, 3, 0, 30)));

  it('fails loudly on 12-hour output instead of returning a wrong instant', () =>
    expect(() => wallTimeFromParts(parts('02', [{ type: 'dayPeriod', value: 'PM' }]))).toThrow(
      /12-hour/,
    ));
});

describe('localClockTime', () => {
  it('reads the local HH:MM of an instant', () => {
    expect(localClockTime('Asia/Manila', new Date('2026-12-05T12:00:00.000Z'))).toBe('20:00');
    expect(localClockTime('Asia/Manila', new Date('2026-12-05T16:00:30.500Z'))).toBe('00:00');
  });

  it('reads hour 24 as 00 and fails loudly on 12-hour output', () => {
    const parts = (hour: string, extra: Intl.DateTimeFormatPart[] = []) =>
      [
        { type: 'month', value: '12' },
        { type: 'day', value: '03' },
        { type: 'year', value: '2026' },
        { type: 'hour', value: hour },
        { type: 'minute', value: '30' },
        ...extra,
      ] as Intl.DateTimeFormatPart[];
    expect(clockTimeFromParts(parts('24'))).toBe('00:30');
    expect(() => clockTimeFromParts(parts('02', [{ type: 'dayPeriod', value: 'PM' }]))).toThrow(
      /12-hour/,
    );
  });
});

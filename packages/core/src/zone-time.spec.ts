import { observesDst, resolveLocalTime, sameClock } from './zone-time.js';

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

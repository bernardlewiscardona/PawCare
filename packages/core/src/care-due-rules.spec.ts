import { CARE_DUE_WINDOW_DAYS, isDoseOverdue, vaccineDueGroup } from './care-due-rules.js';

describe('vaccineDueGroup', () => {
  const today = '2026-12-07';

  it('has a 30-day window', () => {
    expect(CARE_DUE_WINDOW_DAYS).toBe(30);
  });

  it('groups a due date before today as overdue, however old', () => {
    expect(vaccineDueGroup('2026-12-06', today)).toBe('OVERDUE');
    expect(vaccineDueGroup('2020-01-01', today)).toBe('OVERDUE');
  });

  it('groups today as today', () => {
    expect(vaccineDueGroup('2026-12-07', today)).toBe('TODAY');
  });

  it('groups the next 30 days as upcoming and stops after them', () => {
    expect(vaccineDueGroup('2026-12-08', today)).toBe('UPCOMING');
    expect(vaccineDueGroup('2027-01-06', today)).toBe('UPCOMING');
    expect(vaccineDueGroup('2027-01-07', today)).toBeNull();
  });
});

describe('isDoseOverdue', () => {
  it('is overdue only strictly after the scheduled instant', () => {
    const scheduledAt = '2026-12-07T00:00:00.000Z';
    expect(isDoseOverdue(scheduledAt, new Date('2026-12-07T00:00:00.000Z'))).toBe(false);
    expect(isDoseOverdue(scheduledAt, new Date('2026-12-07T00:00:00.001Z'))).toBe(true);
    expect(isDoseOverdue(scheduledAt, new Date('2026-12-06T23:59:59.999Z'))).toBe(false);
  });
});

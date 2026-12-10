import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_CANCELED_MESSAGE,
  APPOINTMENT_SAVED_MESSAGE,
  APPOINTMENT_UPDATED_MESSAGE,
  appointmentInterval,
  checkAppointmentDate,
  checkDurationMinutes,
  intervalsOverlap,
  localParts,
  normalizeAppointmentLocation,
  normalizeAppointmentNotes,
  normalizeAppointmentProvider,
  normalizeAppointmentTitle,
  normalizeCancelReason,
  normalizeProviderContact,
  overlapWarning,
} from './appointment-rules.js';

const NOW = new Date('2026-12-09T12:00:00Z');
const NY = 'America/New_York';
const TITLE_ERROR = { error: 'Enter a title of 1–150 characters.' };
const PROVIDER_ERROR = { error: 'Enter a clinic or provider name of 1–150 characters.' };
const DURATION_ERROR = { error: 'Enter a length of 1–480 minutes.' };

describe('appointment rules', () => {
  it('exports the saved copy verbatim', () => {
    expect(APPOINTMENT_SAVED_MESSAGE).toBe(
      'Saved to your diary. Arrange or confirm this visit directly with your clinic',
    );
  });

  it('exports the edit copy verbatim', () => {
    expect(APPOINTMENT_UPDATED_MESSAGE).toBe(
      'This updates your diary only. Contact your clinic to arrange the change.',
    );
  });

  it('exports the cancel copy verbatim', () => {
    expect(APPOINTMENT_CANCELED_MESSAGE).toBe(
      'This cancels the diary entry only. Contact your clinic separately',
    );
  });

  it('cancel reason: optional, trimmed, up to 500 code points', () => {
    const error = { error: 'Enter a reason of up to 500 characters.' };
    expect(normalizeCancelReason(undefined)).toBeNull();
    expect(normalizeCancelReason(null)).toBeNull();
    expect(normalizeCancelReason('   ')).toBeNull();
    expect(normalizeCancelReason(' Clinic closed ')).toBe('Clinic closed');
    expect(normalizeCancelReason('🐶'.repeat(500))).toBe('🐶'.repeat(500));
    expect(normalizeCancelReason('é'.repeat(501))).toEqual(error);
  });

  it('title: 1–150 code points, trimmed', () => {
    expect(normalizeAppointmentTitle('  Checkup ')).toBe('Checkup');
    expect(normalizeAppointmentTitle('🐶'.repeat(150))).toBe('🐶'.repeat(150));
    expect(normalizeAppointmentTitle('🐶'.repeat(151))).toEqual(TITLE_ERROR);
    expect(normalizeAppointmentTitle('   ')).toEqual(TITLE_ERROR);
  });

  it('provider: required, 1–150', () => {
    expect(normalizeAppointmentProvider(' Harbor Vet ')).toBe('Harbor Vet');
    expect(normalizeAppointmentProvider('x'.repeat(150))).toBe('x'.repeat(150));
    expect(normalizeAppointmentProvider('x'.repeat(151))).toEqual(PROVIDER_ERROR);
    expect(normalizeAppointmentProvider('')).toEqual(PROVIDER_ERROR);
  });

  it('optional text: blank → null, limits 200/500/2000', () => {
    expect(normalizeProviderContact('  ')).toBeNull();
    expect(normalizeProviderContact('x'.repeat(200))).toBe('x'.repeat(200));
    expect(normalizeProviderContact('x'.repeat(201))).toEqual({
      error: 'Keep contact details to 200 characters.',
    });
    expect(normalizeAppointmentLocation(' ')).toBeNull();
    expect(normalizeAppointmentLocation('x'.repeat(500))).toBe('x'.repeat(500));
    expect(normalizeAppointmentLocation('x'.repeat(501))).toEqual({
      error: 'Keep the location to 500 characters.',
    });
    expect(normalizeAppointmentNotes('')).toBeNull();
    expect(normalizeAppointmentNotes('x'.repeat(2000))).toBe('x'.repeat(2000));
    expect(normalizeAppointmentNotes('x'.repeat(2001))).toEqual({
      error: 'Keep notes to 2,000 characters.',
    });
  });

  it.each([0, 481, 1.5, -1, Number.NaN])('duration %s is refused', (v) => {
    expect(checkDurationMinutes(v)).toEqual(DURATION_ERROR);
  });

  it.each([1, 480])('duration %s is accepted', (v) => {
    expect(checkDurationMinutes(v)).toBe(v);
  });

  it('interval: UTC start and end in the entered zone', () => {
    expect(appointmentInterval({ date: '2027-07-15', time: '09:00' }, 45, NY, NOW)).toEqual({
      startsAt: '2027-07-15T13:00:00.000Z',
      endsAt: '2027-07-15T13:45:00.000Z',
    });
  });

  it('interval: refuses a bad duration', () => {
    expect(appointmentInterval({ date: '2027-07-15', time: '09:00' }, 0, NY, NOW)).toEqual(
      DURATION_ERROR,
    );
  });

  it('interval: skipped time refused, repeated time needs a choice', () => {
    expect(appointmentInterval({ date: '2027-03-14', time: '02:30' }, 30, NY, NOW)).toEqual({
      error:
        "This time doesn't exist on that date because the clocks changed. Choose another time.",
    });
    expect(appointmentInterval({ date: '2027-11-07', time: '01:30' }, 30, NY, NOW)).toEqual({
      error: 'This time happens twice on that date. Choose the earlier or the later one.',
    });
    expect(
      appointmentInterval({ date: '2027-11-07', time: '01:30', repeated: 'EARLIER' }, 60, NY, NOW),
    ).toEqual({ startsAt: '2027-11-07T05:30:00.000Z', endsAt: '2027-11-07T06:30:00.000Z' });
    expect(
      appointmentInterval({ date: '2027-11-07', time: '01:30', repeated: 'LATER' }, 60, NY, NOW),
    ).toEqual({ startsAt: '2027-11-07T06:30:00.000Z', endsAt: '2027-11-07T07:30:00.000Z' });
  });

  it('interval: past start refused', () => {
    expect(appointmentInterval({ date: '2026-12-09', time: '07:00' }, 30, 'UTC', NOW)).toEqual({
      error: 'Choose a time in the future.',
    });
  });

  it('start date: today or later in the entered zone', () => {
    // 12:00Z on 9 Dec is still 07:00 on 9 Dec in New York, and already 02:00 on 10 Dec in Kiritimati.
    expect(checkAppointmentDate('2026-12-09', NY, NOW)).toBe('2026-12-09');
    expect(checkAppointmentDate('2026-12-08', NY, NOW)).toEqual({
      error: 'Choose today or a later date.',
    });
    expect(checkAppointmentDate('2026-12-09', 'Pacific/Kiritimati', NOW)).toEqual({
      error: 'Choose today or a later date.',
    });
    expect(checkAppointmentDate('2027-02-30', NY, NOW)).toEqual({ error: expect.any(String) });
  });

  it('local parts: date and time in the zone', () => {
    expect(localParts('2027-07-15T13:00:00.000Z', NY)).toEqual({
      date: '2027-07-15',
      time: '09:00',
    });
    expect(localParts('2027-01-01T03:00:00.000Z', NY)).toEqual({
      date: '2026-12-31',
      time: '22:00',
    });
  });

  it('overlap: half-open intervals, touching does not overlap', () => {
    const a = { startsAt: '2027-01-01T10:00:00.000Z', endsAt: '2027-01-01T11:00:00.000Z' };
    const at = (startsAt: string, endsAt: string) => ({ startsAt, endsAt });
    expect(intervalsOverlap(a, at('2027-01-01T10:59:00.000Z', '2027-01-01T12:00:00.000Z'))).toBe(
      true,
    );
    expect(intervalsOverlap(a, at('2027-01-01T10:15:00.000Z', '2027-01-01T10:30:00.000Z'))).toBe(
      true,
    );
    expect(intervalsOverlap(a, at('2027-01-01T11:00:00.000Z', '2027-01-01T12:00:00.000Z'))).toBe(
      false,
    );
    expect(intervalsOverlap(a, at('2027-01-01T09:00:00.000Z', '2027-01-01T10:00:00.000Z'))).toBe(
      false,
    );
  });

  it('overlap warning names the other visit in its own zone', () => {
    expect(
      overlapWarning({
        title: 'Dental',
        startsAt: '2027-07-15T13:00:00.000Z',
        endsAt: '2027-07-15T14:00:00.000Z',
        timeZone: NY,
      }),
    ).toBe('This overlaps "Dental" on 2027-07-15, 09:00–10:00 (America/New_York). Save anyway?');
  });
});

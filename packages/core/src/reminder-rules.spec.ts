import {
  APPOINTMENT_LEAD_MINUTES,
  DEFAULT_APPOINTMENT_LEAD_MINUTES,
  DEFAULT_DATE_ONLY_DELIVERY_TIME,
  DEFAULT_VACCINE_LEAD_DAYS,
  VACCINE_LEAD_DAYS,
  checkAppointmentLead,
  checkDeliveryTime,
  checkVaccineLead,
} from './reminder-rules.js';

const LEAD_ERROR = { error: 'Choose 24 hours or 1 hour before.' };
const VACCINE_ERROR = { error: 'Choose 7 days or 1 day before.' };
const TIME_ERROR = { error: 'Enter a time between 00:00 and 23:59.' };

describe('reminder defaults', () => {
  it('match the spec', () => {
    expect(APPOINTMENT_LEAD_MINUTES).toEqual([1440, 60]);
    expect(VACCINE_LEAD_DAYS).toEqual([7, 1]);
    expect(DEFAULT_APPOINTMENT_LEAD_MINUTES).toBe(1440);
    expect(DEFAULT_VACCINE_LEAD_DAYS).toBe(7);
    expect(DEFAULT_DATE_ONLY_DELIVERY_TIME).toBe('09:00');
  });
});

describe('checkAppointmentLead', () => {
  it('accepts 24 hours and 1 hour', () => {
    expect(checkAppointmentLead(1440)).toBe(1440);
    expect(checkAppointmentLead(60)).toBe(60);
  });
  it('rejects any other value', () => {
    for (const value of [120, 0, 1440.5, -60])
      expect(checkAppointmentLead(value)).toEqual(LEAD_ERROR);
  });
});

describe('checkVaccineLead', () => {
  it('accepts 7 days and 1 day', () => {
    expect(checkVaccineLead(7)).toBe(7);
    expect(checkVaccineLead(1)).toBe(1);
  });
  it('rejects any other value', () => {
    for (const value of [3, 0, 7.5]) expect(checkVaccineLead(value)).toEqual(VACCINE_ERROR);
  });
});

describe('checkDeliveryTime', () => {
  it('accepts HH:MM from 00:00 to 23:59', () => {
    for (const value of ['00:00', '09:00', '23:59']) expect(checkDeliveryTime(value)).toBe(value);
  });
  it('rejects anything else', () => {
    for (const value of ['24:00', '9:00', '09:60', '09:00:00', '', ' 09:00', '09:0a']) {
      expect(checkDeliveryTime(value)).toEqual(TIME_ERROR);
    }
  });
});

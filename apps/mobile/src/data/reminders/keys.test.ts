import { describe, expect, it } from 'vitest';
import { followUpKey, rootKey, SNOOZE_MARK } from './keys';

describe('reminder keys', () => {
  it('returns a root key unchanged', () => {
    expect(rootKey('dose:0190abc')).toBe('dose:0190abc');
  });

  it('strips everything from the first snooze mark', () => {
    expect(rootKey('custom:ID:2026-12-08~snooze:2')).toBe('custom:ID:2026-12-08');
    expect(SNOOZE_MARK).toBe('~snooze:');
  });

  it('numbers the first follow-up 1 and then counts up', () => {
    expect(followUpKey('vaccine-due:ID:2027-01-10')).toBe('vaccine-due:ID:2027-01-10~snooze:1');
    expect(followUpKey('vaccine-due:ID:2027-01-10~snooze:1')).toBe(
      'vaccine-due:ID:2027-01-10~snooze:2',
    );
  });
});

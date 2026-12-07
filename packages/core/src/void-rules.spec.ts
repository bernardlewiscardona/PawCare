import { normalizeVoidReason } from './void-rules.js';

const REASON_ERROR = { error: 'Enter a reason of 1–500 characters.' };

describe('normalizeVoidReason', () => {
  it('trims', () => expect(normalizeVoidReason(' Wrong pet ')).toBe('Wrong pet'));
  it('needs 1–500 characters', () => {
    expect(normalizeVoidReason('')).toEqual(REASON_ERROR);
    expect(normalizeVoidReason('   ')).toEqual(REASON_ERROR);
    expect(normalizeVoidReason('a'.repeat(500))).toBe('a'.repeat(500));
    expect(normalizeVoidReason('a'.repeat(501))).toEqual(REASON_ERROR);
  });
  it('counts code points', () => {
    expect(normalizeVoidReason('🐾'.repeat(500))).toBe('🐾'.repeat(500));
    expect(normalizeVoidReason('🐾'.repeat(501))).toEqual(REASON_ERROR);
  });
});

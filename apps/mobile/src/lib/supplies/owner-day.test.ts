import { describe, expect, it } from 'vitest';
import { nextOwnerDayChange } from './owner-day';

describe('nextOwnerDayChange', () => {
  it("counts down to the owner's next local midnight", () => {
    expect(nextOwnerDayChange('Asia/Manila', new Date('2026-12-11T15:59:00Z'))).toBe(60_000);
    expect(nextOwnerDayChange('UTC', new Date('2026-12-11T23:00:00Z'))).toBe(3_600_000);
  });

  it('gives up on a zone the device cannot read', () => {
    expect(nextOwnerDayChange('Not/AZone', new Date('2026-12-11T00:00:00Z'))).toBeNull();
  });
});

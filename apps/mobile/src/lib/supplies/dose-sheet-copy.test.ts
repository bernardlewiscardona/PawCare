import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The dose sheet's "Record stock use" step is hidden until prescriptions move to the phone
// database (VC-02-APP / IN-03-RX-APP); its copy must not promise that step.
const source = readFileSync(new URL('../../components/sheets.tsx', import.meta.url), 'utf8');

describe('dose sheet copy', () => {
  it('does not promise a stock step after logging Taken', () => {
    expect(source).not.toMatch(/record stock use next/i);
  });
});

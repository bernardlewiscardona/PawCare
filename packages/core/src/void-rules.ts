import type { RuleError } from './errors.js';
import { normalizeOptionalText } from './pet-rules.js';

/**
 * The reason for voiding a care record (MR-04; later VC-01-EDIT, VC-02-EDIT): 1–500 trimmed code
 * points, matching the `care_records.void_reason` CHECK.
 */
export function normalizeVoidReason(value: string): string | RuleError {
  return normalizeOptionalText(value, 500, 'Enter a reason of 1–500 characters.');
}

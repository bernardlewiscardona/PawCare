import { isRuleError, type RuleError } from './errors.js';
import { normalizeOptionalText } from './pet-rules.js';
import { addDays } from './zone-time.js';

/** Household supply categories (IN-01). */
export const INVENTORY_CATEGORIES = ['FOOD', 'MEDICATION', 'SUPPLEMENT', 'SUPPLY'] as const;
export type InventoryCategory = (typeof INVENTORY_CATEGORIES)[number];

/** The units an item is counted in (IN-01). Nothing ever converts between them. */
export const INVENTORY_UNITS = [
  'PIECE',
  'TABLET',
  'CAPSULE',
  'SACHET',
  'GRAM',
  'MILLILITER',
] as const;
export type InventoryUnit = (typeof INVENTORY_UNITS)[number];

/** Units that count whole items: their quantities must be whole numbers. */
export const DISCRETE_UNITS = ['PIECE', 'TABLET', 'CAPSULE', 'SACHET'] as const;

/** 999,999,999.999 in thousandths: the parked server's `Decimal(12, 3)` column. */
export const MAX_QUANTITY_MILLI = 999_999_999_999;

const NUMBER_ERROR: RuleError = { error: 'Enter a quantity as a number.' };
const NEGATIVE_ERROR: RuleError = { error: 'Enter a quantity of 0 or more.' };
const PRECISION_ERROR: RuleError = { error: 'Enter up to 3 decimal places.' };
const WHOLE_ERROR: RuleError = { error: 'This unit counts whole items. Enter a whole number.' };
const TOO_LARGE_ERROR: RuleError = { error: 'Enter a quantity up to 999,999,999.999.' };

const DECIMAL = /^(-?)(\d*)(?:\.(\d*))?$/;

export function normalizeItemName(value: string): string | RuleError {
  return normalizeOptionalText(value, 150, 'Enter a name of 1–150 characters.');
}

export function isDiscreteUnit(unit: InventoryUnit): boolean {
  return (DISCRETE_UNITS as readonly string[]).includes(unit);
}

/**
 * A quantity of 0 or more in whole thousandths of `unit`. It is checked on its decimal text, so
 * excess precision is refused rather than rounded (`1.2345` g), and discrete units need whole
 * numbers (`1.0` tablet is whole). A number is read as the shortest text that gives it back, which
 * is what was typed. Trailing zeros after the point don't count as precision.
 */
export function toMilli(value: string | number, unit: InventoryUnit): number | RuleError {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NUMBER_ERROR;
    if (value < 0) return NEGATIVE_ERROR;
    if (value >= 1e21) return TOO_LARGE_ERROR;
    if (value > 0 && value < 1e-6) return PRECISION_ERROR;
    text = String(value);
  } else {
    text = value.trim();
  }
  const match = DECIMAL.exec(text);
  if (!match) return NUMBER_ERROR;
  const [, sign, whole = '', rawFraction = ''] = match;
  if (whole === '' && rawFraction === '') return NUMBER_ERROR;
  if (sign === '-') return NEGATIVE_ERROR;

  const fraction = rawFraction.replace(/0+$/, '');
  if (isDiscreteUnit(unit) && fraction !== '') return WHOLE_ERROR;
  if (fraction.length > 3) return PRECISION_ERROR;
  const digits = whole.replace(/^0+/, '');
  if (digits.length > 9) return TOO_LARGE_ERROR;
  return Number(digits || '0') * 1000 + Number(fraction.padEnd(3, '0'));
}

/** Thousandths back to a number for display; exact to the 3 decimals it was stored with. */
export function fromMilli(milli: number): number {
  return milli / 1000;
}

/** A batch's expiry status (IN-02), derived on read and never stored. */
export const BATCH_EXPIRY_STATUSES = ['USABLE', 'EXPIRED', 'UNKNOWN_EXPIRY'] as const;
export type BatchExpiryStatus = (typeof BATCH_EXPIRY_STATUSES)[number];

/**
 * A batch expires at the start of the day after `expiresOn`, so it is still usable on that date.
 * `today` is the owner's local date (YYYY-MM-DD). No date means Unknown: counted as usable,
 * without implying the supply is safe.
 */
export function batchExpiryStatus(expiresOn: string | null, today: string): BatchExpiryStatus {
  if (expiresOn === null) return 'UNKNOWN_EXPIRY';
  return expiresOn < today ? 'EXPIRED' : 'USABLE';
}

/** How many days before a batch's date it counts as expiring soon (IN-04). */
export const EXPIRY_LEAD_DAYS = [7, 30] as const;
export type ExpiryLeadDays = (typeof EXPIRY_LEAD_DAYS)[number];

/**
 * IN-04: a dated batch that hasn't expired, on or after `leadDays` before its date (`today` is the
 * owner's local date). Unknown expiry is never expiring soon.
 */
export function batchExpiresSoon(
  expiresOn: string | null,
  today: string,
  leadDays: number,
): boolean {
  return expiresOn !== null && expiresOn >= today && addDays(expiresOn, -leadDays) <= today;
}

const ZERO_ERROR: RuleError = { error: 'Enter a quantity greater than 0.' };

/** Like `toMilli`, for amounts that must be more than 0 (a restock). */
export function toPositiveMilli(value: string | number, unit: InventoryUnit): number | RuleError {
  const milli = toMilli(value, unit);
  return milli === 0 ? ZERO_ERROR : milli;
}

/** A stock batch's label (IN-02): up to 100 code points, trimmed; blank means no label (`null`). */
export function normalizeStockBatchLabel(value: string): string | null | RuleError {
  return value.trim() === ''
    ? null
    : normalizeOptionalText(value, 100, 'Enter a label of 1–100 characters.');
}

const ZERO_CHANGE_ERROR: RuleError = { error: 'Enter a change other than 0.' };
const CHANGE_NUMBER_ERROR: RuleError = { error: 'Enter a change as a number, like -2 or +1.5.' };

/**
 * A batch adjustment (IN-03): a quantity by the `toMilli` rule with an optional leading `+` or `-`
 * (`"-2"`, `"+1.5"`, `3`), returned as signed thousandths. A change of 0 is refused.
 */
export function toSignedMilli(value: string | number, unit: InventoryUnit): number | RuleError {
  let negative: boolean;
  let milli: number | RuleError;
  if (typeof value === 'number') {
    negative = value < 0;
    milli = toMilli(Math.abs(value), unit);
  } else {
    const text = value.trim();
    const signed = text.startsWith('+') || text.startsWith('-');
    const rest = signed ? text.slice(1) : text;
    // One sign only, written next to the number.
    if (/^[\s+-]/.test(rest)) return CHANGE_NUMBER_ERROR;
    negative = text.startsWith('-');
    milli = toMilli(rest, unit);
  }
  // The quantity rule's wording fits a quantity field; this one is a signed change.
  if (milli === NUMBER_ERROR) return CHANGE_NUMBER_ERROR;
  if (isRuleError(milli)) return milli;
  if (milli === 0) return ZERO_CHANGE_ERROR;
  return negative ? -milli : milli;
}

/** The reason for a disposal or adjustment (IN-03): required, trimmed, 1–500 characters. */
export function normalizeStockReason(value: string): string | RuleError {
  return normalizeOptionalText(value, 500, 'Enter a reason of 1–500 characters.');
}

/**
 * Which batches a use takes from (IN-03), in thousandths. The caller passes the usable batches in
 * batch order (earliest expiry first, unknown expiry last); each is drained before the next.
 * `null` when together they hold less than `milli`, or when `milli` isn't more than 0.
 */
export function allocateUse(
  batches: readonly { id: string; remainingMilli: number }[],
  milli: number,
): { batchId: string; milli: number }[] | null {
  if (milli <= 0) return null;
  const taken: { batchId: string; milli: number }[] = [];
  let left = milli;
  for (const batch of batches) {
    if (left === 0) break;
    if (batch.remainingMilli <= 0) continue;
    const take = Math.min(batch.remainingMilli, left);
    taken.push({ batchId: batch.id, milli: take });
    left -= take;
  }
  return left === 0 ? taken : null;
}

import {
  BATCH_EXPIRY_STATUSES,
  EXPIRY_LEAD_DAYS,
  batchExpiresSoon,
  allocateUse,
  normalizeStockReason,
  toSignedMilli,
  DISCRETE_UNITS,
  INVENTORY_CATEGORIES,
  INVENTORY_UNITS,
  MAX_QUANTITY_MILLI,
  fromMilli,
  batchExpiryStatus,
  normalizeStockBatchLabel,
  normalizeItemName,
  toMilli,
  toPositiveMilli,
} from './inventory-rules.js';

const NAME_ERROR = { error: 'Enter a name of 1–150 characters.' };
const NUMBER_ERROR = { error: 'Enter a quantity as a number.' };
const NEGATIVE_ERROR = { error: 'Enter a quantity of 0 or more.' };
const PRECISION_ERROR = { error: 'Enter up to 3 decimal places.' };
const WHOLE_ERROR = { error: 'This unit counts whole items. Enter a whole number.' };
const TOO_LARGE_ERROR = { error: 'Enter a quantity up to 999,999,999.999.' };

describe('inventory lists', () => {
  it('has the spec categories and units', () => {
    expect(INVENTORY_CATEGORIES).toEqual(['FOOD', 'MEDICATION', 'SUPPLEMENT', 'SUPPLY']);
    expect(INVENTORY_UNITS).toEqual(['PIECE', 'TABLET', 'CAPSULE', 'SACHET', 'GRAM', 'MILLILITER']);
    expect(DISCRETE_UNITS).toEqual(['PIECE', 'TABLET', 'CAPSULE', 'SACHET']);
  });
});

describe('normalizeItemName', () => {
  it('trims and allows 1–150 code points', () => {
    expect(normalizeItemName(' Kibble ')).toBe('Kibble');
    expect(normalizeItemName('a'.repeat(150))).toBe('a'.repeat(150));
    expect(normalizeItemName('🐾'.repeat(150))).toBe('🐾'.repeat(150));
  });
  it('rejects blank and too long', () => {
    expect(normalizeItemName('')).toEqual(NAME_ERROR);
    expect(normalizeItemName('   ')).toEqual(NAME_ERROR);
    expect(normalizeItemName('a'.repeat(151))).toEqual(NAME_ERROR);
  });
});

describe('toMilli', () => {
  it('takes decimal strings and numbers in thousandths', () => {
    expect(toMilli('0', 'GRAM')).toBe(0);
    expect(toMilli('1.25', 'GRAM')).toBe(1250);
    expect(toMilli(' 1.230 ', 'MILLILITER')).toBe(1230);
    expect(toMilli('0.001', 'GRAM')).toBe(1);
    expect(toMilli('.5', 'GRAM')).toBe(500);
    expect(toMilli('7.', 'GRAM')).toBe(7000);
    expect(toMilli(2.5, 'GRAM')).toBe(2500);
    expect(toMilli(0.1, 'GRAM')).toBe(100);
    expect(toMilli(30, 'TABLET')).toBe(30000);
  });
  it('accepts a whole value written with zero decimals for discrete units', () => {
    expect(toMilli('1.0', 'TABLET')).toBe(1000);
    expect(toMilli('2.000', 'SACHET')).toBe(2000);
  });
  it('rejects excess precision instead of rounding', () => {
    expect(toMilli('1.2345', 'GRAM')).toEqual(PRECISION_ERROR);
    expect(toMilli(1.2345, 'GRAM')).toEqual(PRECISION_ERROR);
    expect(toMilli('0.0001', 'MILLILITER')).toEqual(PRECISION_ERROR);
  });
  it('requires whole numbers for discrete units', () => {
    for (const unit of DISCRETE_UNITS) expect(toMilli('2.5', unit)).toEqual(WHOLE_ERROR);
    expect(toMilli('0.001', 'PIECE')).toEqual(WHOLE_ERROR);
  });
  it('rejects quantities below zero', () => {
    expect(toMilli('-1', 'GRAM')).toEqual(NEGATIVE_ERROR);
    expect(toMilli(-0.5, 'GRAM')).toEqual(NEGATIVE_ERROR);
  });
  it('rejects anything that is not a plain decimal', () => {
    for (const value of ['', ' ', 'abc', '1,5', '1e3', '0x10', '+1', '1.2.3', '.']) {
      expect(toMilli(value, 'GRAM')).toEqual(NUMBER_ERROR);
    }
    expect(toMilli(Number.NaN, 'GRAM')).toEqual(NUMBER_ERROR);
    expect(toMilli(Number.POSITIVE_INFINITY, 'GRAM')).toEqual(NUMBER_ERROR);
  });
  it('allows up to the server column limit', () => {
    expect(toMilli('999999999.999', 'GRAM')).toBe(MAX_QUANTITY_MILLI);
    expect(toMilli('999999999', 'PIECE')).toBe(999_999_999_000);
    expect(toMilli('1000000000', 'GRAM')).toEqual(TOO_LARGE_ERROR);
    expect(toMilli(1e21, 'GRAM')).toEqual(TOO_LARGE_ERROR);
    expect(toMilli('00000000000000000001', 'GRAM')).toBe(1000);
  });
});

describe('fromMilli', () => {
  it('turns thousandths back into a number', () => {
    expect(fromMilli(0)).toBe(0);
    expect(fromMilli(1250)).toBe(1.25);
    expect(fromMilli(1)).toBe(0.001);
    expect(fromMilli(MAX_QUANTITY_MILLI)).toBe(999999999.999);
  });
});

describe('batchExpiryStatus', () => {
  it('lists the three statuses', () => {
    expect(BATCH_EXPIRY_STATUSES).toEqual(['USABLE', 'EXPIRED', 'UNKNOWN_EXPIRY']);
  });

  it('is usable through its expiry date and expired the day after', () => {
    expect(batchExpiryStatus('2026-12-11', '2026-12-11')).toBe('USABLE');
    expect(batchExpiryStatus('2026-12-12', '2026-12-11')).toBe('USABLE');
    expect(batchExpiryStatus('2026-12-10', '2026-12-11')).toBe('EXPIRED');
    expect(batchExpiryStatus('2025-12-31', '2026-01-01')).toBe('EXPIRED');
  });

  it('treats no date as unknown', () => {
    expect(batchExpiryStatus(null, '2026-12-11')).toBe('UNKNOWN_EXPIRY');
  });
});

describe('toPositiveMilli', () => {
  const ZERO_ERROR = { error: 'Enter a quantity greater than 0.' };

  it('refuses 0 and keeps the IN-01 rules', () => {
    expect(toPositiveMilli('0', 'GRAM')).toEqual(ZERO_ERROR);
    expect(toPositiveMilli('0.000', 'GRAM')).toEqual(ZERO_ERROR);
    expect(toPositiveMilli(0.0, 'TABLET')).toEqual(ZERO_ERROR);
    expect(toPositiveMilli('2.5', 'TABLET')).toEqual(WHOLE_ERROR);
    expect(toPositiveMilli('-1', 'GRAM')).toEqual({ error: 'Enter a quantity of 0 or more.' });
    expect(toPositiveMilli('0.001', 'GRAM')).toBe(1);
    expect(toPositiveMilli(3, 'TABLET')).toBe(3000);
  });
});

describe('normalizeStockBatchLabel', () => {
  it('trims, limits to 100 characters and reads blank as no label', () => {
    expect(normalizeStockBatchLabel('  Lot A7 ')).toBe('Lot A7');
    expect(normalizeStockBatchLabel('x'.repeat(100))).toBe('x'.repeat(100));
    expect(normalizeStockBatchLabel('x'.repeat(101))).toEqual({
      error: 'Enter a label of 1–100 characters.',
    });
    expect(normalizeStockBatchLabel('   ')).toBeNull();
    expect(normalizeStockBatchLabel('')).toBeNull();
  });
});

describe('toSignedMilli', () => {
  it('reads a signed change', () => {
    expect(toSignedMilli('-2', 'TABLET')).toBe(-2000);
    expect(toSignedMilli('+1.5', 'GRAM')).toBe(1500);
    expect(toSignedMilli(' 3 ', 'GRAM')).toBe(3000);
    expect(toSignedMilli(-0.25, 'MILLILITER')).toBe(-250);
  });

  it('refuses zero, a second sign and halves of whole units', () => {
    for (const v of ['0', '-0', '+0.000', 0]) {
      expect(toSignedMilli(v, 'GRAM')).toEqual({ error: 'Enter a change other than 0.' });
    }
    const changeError = { error: 'Enter a change as a number, like -2 or +1.5.' };
    for (const v of ['--1', '+ 1', 'abc', '-', ''])
      expect(toSignedMilli(v, 'GRAM')).toEqual(changeError);
    expect(toSignedMilli(Number.NaN, 'GRAM')).toEqual(changeError);
    expect(toSignedMilli('-0.5', 'TABLET')).toEqual(WHOLE_ERROR);
  });
});

describe('normalizeStockReason', () => {
  it('trims and requires 1–500 characters', () => {
    const error = { error: 'Enter a reason of 1–500 characters.' };
    expect(normalizeStockReason('  Spilled ')).toBe('Spilled');
    expect(normalizeStockReason('   ')).toEqual(error);
    expect(normalizeStockReason('x'.repeat(501))).toEqual(error);
  });
});

describe('allocateUse', () => {
  const b = (id: string, remainingMilli: number) => ({ id, remainingMilli });

  it('takes from the batches in order, spanning as many as needed', () => {
    expect(allocateUse([b('a', 2000), b('z', 0), b('c', 5000)], 4500)).toEqual([
      { batchId: 'a', milli: 2000 },
      { batchId: 'c', milli: 2500 },
    ]);
    expect(allocateUse([b('a', 2000)], 2000)).toEqual([{ batchId: 'a', milli: 2000 }]);
  });

  it('returns null when there is not enough', () => {
    expect(allocateUse([b('a', 2000)], 2001)).toBeNull();
    expect(allocateUse([], 1)).toBeNull();
  });

  it('returns null for an amount of 0 or less', () => {
    expect(allocateUse([b('a', 2000)], 0)).toBeNull();
    expect(allocateUse([b('a', 2000)], -1000)).toBeNull();
  });
});

describe('batchExpiresSoon', () => {
  it('offers the two leads', () => {
    expect(EXPIRY_LEAD_DAYS).toEqual([7, 30]);
  });

  it('is true from the lead before the date through the date itself', () => {
    expect(batchExpiresSoon('2026-12-18', '2026-12-11', 7)).toBe(true);
    expect(batchExpiresSoon('2026-12-19', '2026-12-11', 7)).toBe(false);
    expect(batchExpiresSoon('2027-01-10', '2026-12-11', 30)).toBe(true);
    expect(batchExpiresSoon('2026-12-11', '2026-12-11', 7)).toBe(true);
  });

  it('is false once expired, and for an unknown date', () => {
    expect(batchExpiresSoon('2026-12-10', '2026-12-11', 7)).toBe(false);
    expect(batchExpiresSoon(null, '2026-12-11', 30)).toBe(false);
  });
});

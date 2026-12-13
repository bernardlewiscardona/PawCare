import {
  DISCRETE_UNITS,
  INVENTORY_CATEGORIES,
  INVENTORY_UNITS,
  MAX_QUANTITY_MILLI,
  fromMilli,
  normalizeItemName,
  toMilli,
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

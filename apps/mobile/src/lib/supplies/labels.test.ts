import { describe, expect, it } from 'vitest';
import {
  CATEGORY_OPTIONS,
  UNIT_OPTIONS,
  batchName,
  categoryIllustration,
  categoryLabel,
  isWholeUnit,
  quantityText,
  signedQuantityText,
  unitText,
} from './labels';

describe('supply labels', () => {
  it('names categories and units as the spec does', () => {
    expect(CATEGORY_OPTIONS.map((o) => o.label)).toEqual([
      'Food',
      'Medication',
      'Supplement',
      'Supply',
    ]);
    expect(CATEGORY_OPTIONS.map((o) => o.value)).toEqual([
      'FOOD',
      'MEDICATION',
      'SUPPLEMENT',
      'SUPPLY',
    ]);
    expect(UNIT_OPTIONS.map((o) => o.label)).toEqual([
      'Pieces',
      'Tablets',
      'Capsules',
      'Sachets',
      'Grams (g)',
      'Millilitres (ml)',
    ]);
    expect(categoryLabel('SUPPLEMENT')).toBe('Supplement');
    expect(categoryIllustration('FOOD')).toBe('food-bag');
    expect(categoryIllustration('MEDICATION')).toBe('pill-bottle');
    expect(categoryIllustration('SUPPLEMENT')).toBe('vial');
    expect(categoryIllustration('SUPPLY')).toBe('box');
  });

  it('writes quantities with their unit', () => {
    expect(quantityText(1, 'PIECE')).toBe('1 piece');
    expect(quantityText(3, 'TABLET')).toBe('3 tablets');
    expect(quantityText(0, 'CAPSULE')).toBe('0 capsules');
    expect(quantityText(2.5, 'GRAM')).toBe('2.5 g');
    expect(quantityText(250, 'MILLILITER')).toBe('250 ml');
    expect(unitText('SACHET', 2)).toBe('sachets');
  });

  it('signs changes with a true minus', () => {
    expect(signedQuantityText(-2, 'CAPSULE')).toBe('−2 capsules');
    expect(signedQuantityText(1, 'SACHET')).toBe('+1 sachet');
    expect(signedQuantityText(0, 'GRAM')).toBe('0 g');
  });

  it('knows which units count whole items', () => {
    expect(isWholeUnit('PIECE')).toBe(true);
    expect(isWholeUnit('TABLET')).toBe(true);
    expect(isWholeUnit('GRAM')).toBe(false);
    expect(isWholeUnit('MILLILITER')).toBe(false);
  });

  it('names batches', () => {
    expect(batchName('A12')).toBe('Batch A12');
    expect(batchName(null)).toBe('Unlabelled batch');
  });
});

import type { IllustrationName } from '@/components/ui/illustration';
import type { InventoryCategory, InventoryUnit } from '../../data/types';
import { formatNumber } from '../format';

/** Supply categories in form order (IN-01). */
export const CATEGORY_OPTIONS: readonly { value: InventoryCategory; label: string }[] = [
  { value: 'FOOD', label: 'Food' },
  { value: 'MEDICATION', label: 'Medication' },
  { value: 'SUPPLEMENT', label: 'Supplement' },
  { value: 'SUPPLY', label: 'Supply' },
];

/** Units in picker order (IN-01). */
export const UNIT_OPTIONS: readonly { value: InventoryUnit; label: string }[] = [
  { value: 'PIECE', label: 'Pieces' },
  { value: 'TABLET', label: 'Tablets' },
  { value: 'CAPSULE', label: 'Capsules' },
  { value: 'SACHET', label: 'Sachets' },
  { value: 'GRAM', label: 'Grams (g)' },
  { value: 'MILLILITER', label: 'Millilitres (ml)' },
];

const ILLUSTRATION: Record<InventoryCategory, IllustrationName> = {
  FOOD: 'food-bag',
  MEDICATION: 'pill-bottle',
  SUPPLEMENT: 'vial',
  SUPPLY: 'box',
};

/** Singular names of the units counted in whole items; the others are abbreviations. */
const WHOLE: Partial<Record<InventoryUnit, string>> = {
  PIECE: 'piece',
  TABLET: 'tablet',
  CAPSULE: 'capsule',
  SACHET: 'sachet',
};
const MEASURED: Partial<Record<InventoryUnit, string>> = { GRAM: 'g', MILLILITER: 'ml' };

export function categoryLabel(category: InventoryCategory): string {
  return CATEGORY_OPTIONS.find((o) => o.value === category)?.label ?? category;
}

export function categoryIllustration(category: InventoryCategory): IllustrationName {
  return ILLUSTRATION[category];
}

/** Whole items only: pieces, tablets, capsules and sachets take no decimals. */
export function isWholeUnit(unit: InventoryUnit): boolean {
  return WHOLE[unit] !== undefined;
}

/** "tablet" / "tablets", "g", "ml". */
export function unitText(unit: InventoryUnit, quantity: number): string {
  const whole = WHOLE[unit];
  if (whole === undefined) return MEASURED[unit] ?? unit;
  return Math.abs(quantity) === 1 ? whole : `${whole}s`;
}

/** "3 tablets", "2.5 g". */
export function quantityText(quantity: number, unit: InventoryUnit): string {
  return `${formatNumber(quantity)} ${unitText(unit, quantity)}`;
}

/** "+3 tablets", "−2 tablets" (a true minus sign), "0 g". */
export function signedQuantityText(quantity: number, unit: InventoryUnit): string {
  const sign = quantity > 0 ? '+' : quantity < 0 ? '−' : '';
  return `${sign}${quantityText(Math.abs(quantity), unit)}`;
}

/** "Batch A12", or "Unlabelled batch". */
export function batchName(label: string | null): string {
  return label ? `Batch ${label}` : 'Unlabelled batch';
}

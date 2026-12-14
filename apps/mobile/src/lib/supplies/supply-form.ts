import type {
  CreateInventoryItemInput,
  InventoryCategory,
  InventoryItem,
  InventoryUnit,
  UpdateInventoryItemInput,
} from '../../data/types';

/** The supply form; keys match the data layer's field names, so its field errors fit as they are. */
export type SupplyFormState = {
  name: string;
  category: InventoryCategory | null;
  unit: InventoryUnit | null;
  petIds: string[];
  /** As typed; sent as text so the data layer checks it exactly. */
  lowStockThreshold: string;
  expiryLeadDays: 7 | 30;
};

export const EMPTY_SUPPLY_FORM: SupplyFormState = {
  name: '',
  category: null,
  unit: null,
  petIds: [],
  lowStockThreshold: '',
  expiryLeadDays: 7,
};

export type Built<T> = { ok: true; input: T } | { ok: false; fields: Record<string, string> };

/** The picks the data layer can only refuse as a shape error; their copy is the screen's. */
function missingPicks(form: SupplyFormState): Record<string, string> {
  const fields: Record<string, string> = {};
  if (form.category === null) fields.category = 'Choose a category.';
  if (form.unit === null) fields.unit = 'Choose how you count it.';
  return fields;
}

export function buildCreateInput(form: SupplyFormState): Built<CreateInventoryItemInput> {
  const fields = missingPicks(form);
  if (form.category === null || form.unit === null) return { ok: false, fields };
  const threshold = form.lowStockThreshold.trim();
  return {
    ok: true,
    input: {
      name: form.name.trim(),
      category: form.category,
      unit: form.unit,
      petIds: form.petIds,
      ...(threshold === '' ? {} : { lowStockThreshold: threshold }),
      expiryLeadDays: form.expiryLeadDays,
    },
  };
}

/** The whole form, checked against `item.version`; a blank threshold clears it. */
export function buildUpdateInput(
  form: SupplyFormState,
  item: { id: string; version: number },
): Built<UpdateInventoryItemInput> {
  const fields = missingPicks(form);
  if (form.category === null || form.unit === null) return { ok: false, fields };
  const threshold = form.lowStockThreshold.trim();
  return {
    ok: true,
    input: {
      id: item.id,
      version: item.version,
      name: form.name.trim(),
      category: form.category,
      unit: form.unit,
      petIds: form.petIds,
      lowStockThreshold: threshold === '' ? null : threshold,
      expiryLeadDays: form.expiryLeadDays,
    },
  };
}

export function formFromItem(item: InventoryItem): SupplyFormState {
  return {
    name: item.name,
    category: item.category,
    unit: item.unit,
    petIds: item.pets.map((p) => p.id),
    lowStockThreshold: item.lowStockThreshold === null ? '' : String(item.lowStockThreshold),
    expiryLeadDays: item.expiryLeadDays,
  };
}

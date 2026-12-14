import { useState } from 'react';
import { useDiscardGuard } from '@/components/discard-guard';
import { SelectSheet } from '@/components/sheets';
import { AppText } from '@/components/ui/app-text';
import { Banner } from '@/components/ui/feedback';
import { Field, FieldGroup } from '@/components/ui/field';
import { ModalHeader } from '@/components/ui/header';
import { Chip } from '@/components/ui/pill';
import { StackScreen, WrapRow } from '@/components/ui/screen';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { InventoryUnit } from '@/data';
import { CATEGORY_OPTIONS, UNIT_OPTIONS, isWholeUnit, unitText } from '@/lib/supplies/labels';
import type { SupplyFormState } from '@/lib/supplies/supply-form';
import { useSubmit } from '@/lib/supplies/use-submit';
import { color as palette, space } from '@/theme/tokens';

const LEADS = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
] as const;

/** What a save led to: leave the form, or stay with field errors and an optional banner. */
export type SupplySaveOutcome =
  | { kind: 'saved'; leave: () => void }
  | { kind: 'stay'; fields?: Record<string, string>; banner?: string };

export type SupplyFormPet = { id: string; name: string; archived: boolean };

/**
 * Figma: 60 Supplies / Item form (Empty, Filled, Error, Success), for adding and (our call, no
 * Figma frame) editing a supply. IN-01-APP / IN-04-APP. Keeps the owner's input on every error.
 */
export function SupplyForm({
  mode,
  initial,
  pets,
  onSave,
}: {
  mode: 'add' | 'edit';
  initial: SupplyFormState;
  /** Active pets, plus on edit the archived pets already linked (removable, never addable). */
  pets: SupplyFormPet[];
  onSave: (form: SupplyFormState) => Promise<SupplySaveOutcome>;
}) {
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<string | undefined>();
  const { busy: saving, submit, release } = useSubmit();
  const [unitPicker, setUnitPicker] = useState(false);
  const guard = useDiscardGuard(form, 'item');
  const set = (patch: Partial<SupplyFormState>) => setForm((f) => ({ ...f, ...patch }));
  const unitLocked = mode === 'edit';

  const save = async () => {
    // Saved: the gate stays shut while the screen leaves, so a second tap can't save twice.
    const ran = await submit(() => onSave(form));
    if (ran === null) return;
    const outcome = ran.value;
    if (outcome.kind === 'saved') {
      guard.leave(outcome.leave);
      return;
    }
    release();
    setErrors(outcome.fields ?? {});
    setBanner(outcome.banner);
  };

  const shownPets = pets.filter((p) => !p.archived || form.petIds.includes(p.id));
  const unitLabel = UNIT_OPTIONS.find((o) => o.value === form.unit)?.label ?? '';

  return (
    <StackScreen
      layout="form"
      gap={space[2] + 2}
      header={
        <ModalHeader
          title={mode === 'add' ? 'Add item' : 'Edit item'}
          onAction={() => void save()}
          actionDisabled={saving}
        />
      }
    >
      {banner ? <Banner tone="warning" body={banner} /> : null}
      <Field
        label="Name"
        value={form.name}
        onChangeText={(name) => set({ name })}
        placeholder="e.g. Small-breed kibble"
        maxLength={150}
        error={errors.name}
      />
      <FieldGroup label="Category" error={errors.category}>
        <WrapRow>
          {CATEGORY_OPTIONS.map((c) => (
            <Chip
              key={c.value}
              label={c.label}
              selected={form.category === c.value}
              onPress={() => set({ category: c.value })}
            />
          ))}
        </WrapRow>
      </FieldGroup>
      <Field
        label="Unit"
        value={unitLabel}
        placeholder="Choose a unit"
        trailingIcon={unitLocked ? undefined : 'chevron-down'}
        helper="Locked after the first stock change."
        error={errors.unit}
        disabled={unitLocked}
        onPress={unitLocked ? undefined : () => setUnitPicker(true)}
      />
      {shownPets.length > 0 ? (
        <FieldGroup label="Used by" error={errors.petIds}>
          <WrapRow>
            {shownPets.map((p) => {
              const on = form.petIds.includes(p.id);
              return (
                <Chip
                  key={p.id}
                  label={p.archived ? `${p.name} (archived)` : p.name}
                  multi
                  selected={on}
                  onPress={() =>
                    set({
                      petIds: on ? form.petIds.filter((x) => x !== p.id) : [...form.petIds, p.id],
                    })
                  }
                />
              );
            })}
          </WrapRow>
        </FieldGroup>
      ) : null}
      <Field
        label="Low-stock alert at (optional)"
        value={form.lowStockThreshold}
        onChangeText={(lowStockThreshold) => set({ lowStockThreshold })}
        placeholder="Quantity"
        suffix={form.unit ? unitText(form.unit, Number(form.lowStockThreshold) || 2) : 'units'}
        keyboardType={form.unit && isWholeUnit(form.unit) ? 'number-pad' : 'decimal-pad'}
        helper="We’ll warn you when usable stock falls to this."
        error={errors.lowStockThreshold}
      />
      <FieldGroup label="Warn before expiry" error={errors.expiryLeadDays}>
        <SegmentedControl
          segments={LEADS}
          value={form.expiryLeadDays === 30 ? '30' : '7'}
          onChange={(v) => set({ expiryLeadDays: v === '30' ? 30 : 7 })}
          accessibilityLabel="Warn before expiry"
        />
      </FieldGroup>
      {mode === 'add' ? (
        <AppText variant="caption" color={palette.text.secondary}>
          New items start at 0. Add stock with Restock after saving.
        </AppText>
      ) : null}
      <SelectSheet<InventoryUnit>
        visible={unitPicker}
        title="Unit"
        options={UNIT_OPTIONS.map((u) => ({ value: u.value, label: u.label }))}
        value={form.unit ?? undefined}
        onSelect={(unit) => set({ unit })}
        onClose={() => setUnitPicker(false)}
      />
      {guard.dialog}
    </StackScreen>
  );
}

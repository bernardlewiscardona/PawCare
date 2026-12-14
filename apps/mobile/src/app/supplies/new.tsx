import { router } from 'expo-router';
import { SupplyForm, type SupplySaveOutcome } from '@/components/supply-form';
import { useToast } from '@/components/ui/feedback';
import { Spinner } from '@/components/ui/spinner';
import { useData, useLiveQuery } from '@/data';
import { toScreenError } from '@/lib/supplies/screen-error';
import {
  EMPTY_SUPPLY_FORM,
  buildCreateInput,
  type SupplyFormState,
} from '@/lib/supplies/supply-form';
import { readAllPages } from '@/lib/supplies/tables';

/** Figma: 60 Supplies / Item form. Adds a supply on the phone database (IN-01-APP, IN-04-APP). */
export default function NewSupplyScreen() {
  const data = useData();
  const toast = useToast();
  const pets = useLiveQuery(
    ['pets'],
    (d) => readAllPages((cursor) => d.pets.list({ limit: 100, cursor })),
    [],
  );

  // The form keeps its first values for the discard check, so it waits for the pets.
  if (pets.data === undefined && pets.error === undefined) return <Spinner />;

  const save = async (form: SupplyFormState): Promise<SupplySaveOutcome> => {
    const built = buildCreateInput(form);
    if (!built.ok) return { kind: 'stay', fields: built.fields };
    try {
      const item = await data.inventory.create(built.input);
      toast.show('Item added');
      return { kind: 'saved', leave: () => router.replace(`/supplies/${item.id}`) };
    } catch (error) {
      const shown = toScreenError(error);
      if (shown.kind === 'fields') return { kind: 'stay', fields: shown.fields };
      // A pet archived meanwhile is NOT_FOUND; the chips re-read without it.
      if (shown.kind === 'not-found') {
        return { kind: 'stay', banner: 'A pet you chose is no longer available. Check Used by.' };
      }
      return { kind: 'stay', banner: shown.message };
    }
  };

  return (
    <SupplyForm
      mode="add"
      initial={EMPTY_SUPPLY_FORM}
      pets={(pets.data ?? []).map((p) => ({ id: p.id, name: p.name, archived: false }))}
      onSave={save}
    />
  );
}

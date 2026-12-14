import { router, useLocalSearchParams } from 'expo-router';
import { useRef, useState } from 'react';
import { NotFound } from '@/components/not-found';
import { SupplyForm, type SupplyFormPet, type SupplySaveOutcome } from '@/components/supply-form';
import { Banner, useToast } from '@/components/ui/feedback';
import { Spinner } from '@/components/ui/spinner';
import { useData, useLiveQuery, type InventoryItem } from '@/data';
import { GENERIC_ERROR, liveView, toScreenError } from '@/lib/supplies/screen-error';
import { buildUpdateInput, formFromItem, type SupplyFormState } from '@/lib/supplies/supply-form';
import { INVENTORY_TABLES, readAllPages } from '@/lib/supplies/tables';

const STALE = 'This supply changed since you opened it. Review it and save again.';

/**
 * Edits a supply (our call: Figma has no edit frame, so this is the add form with the unit locked).
 * IN-01-APP: name, category and pets; IN-04-APP: low-stock alert and expiry warning.
 */
export default function EditSupplyScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const live = useLiveQuery(
    INVENTORY_TABLES,
    async (d) => {
      const [item, pets] = await Promise.all([
        d.inventory.get(id),
        readAllPages((cursor) => d.pets.list({ limit: 100, cursor })),
      ]);
      return { item, pets };
    },
    [id],
  );
  const view = liveView(live);

  if (view.state === 'loading') return <Spinner />;
  if (view.state === 'not-found') return <NotFound title="Supply" />;
  if (view.state === 'error') return <Banner tone="danger" body={GENERIC_ERROR} />;
  const { item, pets } = view.data;
  return (
    <EditSupply
      key={item.id}
      item={item}
      pets={[
        ...pets.map((p) => ({ id: p.id, name: p.name, archived: false })),
        ...item.pets.filter((p) => p.archived),
      ]}
    />
  );
}

/** Holds the supply as first read: later re-reads don't reset what the owner is editing. */
function EditSupply({ item, pets }: { item: InventoryItem; pets: SupplyFormPet[] }) {
  const data = useData();
  const toast = useToast();
  const [first] = useState(() => ({ item, pets }));
  // The version the owner is editing: from the first read, then from a conflict they reviewed.
  // Later re-reads don't move it, so another change is never overwritten unseen.
  const version = useRef(item.version);

  if (first.item.archivedAt !== null) return <NotFound title="Supply" />;

  const save = async (form: SupplyFormState): Promise<SupplySaveOutcome> => {
    const built = buildUpdateInput(form, { id: first.item.id, version: version.current });
    if (!built.ok) return { kind: 'stay', fields: built.fields };
    try {
      await data.inventory.update(built.input);
      toast.show('Changes saved');
      return { kind: 'saved', leave: () => router.back() };
    } catch (error) {
      const shown = toScreenError(error);
      if (shown.kind === 'fields') return { kind: 'stay', fields: shown.fields };
      if (shown.kind === 'conflict') {
        const current = shown.current as InventoryItem | undefined;
        if (current) version.current = current.version;
        return { kind: 'stay', banner: STALE };
      }
      // Archived or gone meanwhile: the supply page shows its state.
      if (shown.kind === 'not-found') return { kind: 'saved', leave: () => router.back() };
      return { kind: 'stay', banner: shown.message };
    }
  };

  return (
    <SupplyForm mode="edit" initial={formFromItem(first.item)} pets={first.pets} onSave={save} />
  );
}

import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useLiveQuery } from '@/data';
import { Banner, EmptyState, Skeleton, useToast } from '@/components/ui/feedback';
import { RootHeader } from '@/components/ui/header';
import { Chip } from '@/components/ui/pill';
import { SupplyRow } from '@/components/ui/rows';
import { BleedRow, TabScreen } from '@/components/ui/screen';
import { SectionHeader } from '@/components/ui/section-header';
import { categoryIllustration, categoryLabel, quantityText } from '@/lib/supplies/labels';
import { liveView } from '@/lib/supplies/screen-error';
import { firstLowSupply, itemBadge } from '@/lib/supplies/status';
import { INVENTORY_TABLES, readAllPages } from '@/lib/supplies/tables';
import { useOwnerDay } from '@/lib/supplies/use-owner-day';
import { space } from '@/theme/tokens';

/**
 * Figma: 60 Supplies / Supplies (Default, Filtered, Empty). Household items, shared by pets, read
 * from the phone database (IN-01-APP, IN-04-APP).
 */
export default function SuppliesScreen() {
  const toast = useToast();
  const day = useOwnerDay();
  const [petFilter, setPetFilter] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);

  const live = useLiveQuery(
    INVENTORY_TABLES,
    async (data) => {
      const [items, pets] = await Promise.all([
        readAllPages((cursor) => data.inventory.list({ petId: petFilter, limit: 100, cursor })),
        readAllPages((cursor) => data.pets.list({ limit: 100, cursor })),
      ]);
      return { items, pets };
    },
    [petFilter, day, attempt],
  );
  const view = liveView(live);

  const header = (
    <RootHeader
      title="Supplies"
      actions={[
        {
          icon: 'search',
          label: 'Search supplies',
          onPress: () => toast.show('Search arrives with the inventory API.', 'info'),
        },
        { icon: 'plus', label: 'Add an item', onPress: () => router.push('/supplies/new') },
      ]}
    />
  );

  if (view.state === 'loading') {
    return (
      <TabScreen header={header}>
        <View style={styles.skeletons} accessibilityLabel="Loading supplies">
          <Skeleton shape="block" height={72} />
          <Skeleton shape="block" height={72} />
          <Skeleton shape="block" height={72} />
        </View>
      </TabScreen>
    );
  }

  if (view.state !== 'ready') {
    return (
      <TabScreen header={header}>
        <Banner
          tone="danger"
          title="Couldn’t load your supplies"
          body="Something went wrong. Try again."
          actionLabel="Try again"
          onAction={() => setAttempt((n) => n + 1)}
        />
      </TabScreen>
    );
  }

  const { items, pets } = view.data;
  const filterName = pets.find((p) => p.id === petFilter)?.name;
  // The filtered pet was archived or is gone: show every supply again.
  if (petFilter !== undefined && filterName === undefined) setPetFilter(undefined);
  const low = petFilter ? undefined : firstLowSupply(items);
  const addItem = () => router.push('/supplies/new');

  return (
    <TabScreen header={header}>
      {view.refreshFailed ? (
        <Banner
          tone="danger"
          body="Couldn’t refresh your supplies."
          actionLabel="Try again"
          onAction={() => setAttempt((n) => n + 1)}
        />
      ) : null}
      {items.length === 0 && petFilter === undefined ? (
        <EmptyState
          illustration="box"
          title="No supplies yet"
          body="Track food, medicine and grooming supplies for the whole household. PawCare warns you when they run low or expire."
          actionLabel="Add an item"
          onAction={addItem}
        />
      ) : (
        <>
          {low ? (
            <Banner
              tone="warning"
              title={`${low.name} running low`}
              body={`${quantityText(low.usableQuantity, low.unit)} usable left. Restock before you run out.`}
              actionLabel="Restock"
              onAction={() =>
                router.push({
                  pathname: '/supplies/[id]',
                  params: { id: low.id, sheet: 'restock' },
                })
              }
            />
          ) : null}
          {pets.length > 0 ? (
            <BleedRow>
              <Chip
                label="All pets"
                selected={petFilter === undefined}
                onPress={() => setPetFilter(undefined)}
              />
              {pets.map((p) => (
                <Chip
                  key={p.id}
                  label={p.name}
                  selected={petFilter === p.id}
                  onPress={() => setPetFilter(p.id)}
                />
              ))}
            </BleedRow>
          ) : null}
          {items.length === 0 ? (
            <EmptyState
              illustration="box"
              title={`No supplies for ${filterName ?? 'this pet'} yet.`}
              body="Link a supply to this pet when you add or edit it."
              actionLabel="Add an item"
              onAction={addItem}
            />
          ) : (
            <>
              <SectionHeader
                title={
                  filterName
                    ? `${items.length} ${items.length === 1 ? 'item' : 'items'} used by ${filterName}`
                    : `${items.length} ${items.length === 1 ? 'item' : 'items'}`
                }
              />
              {items.map((s) => (
                <SupplyRow
                  key={s.id}
                  name={s.name}
                  subtitle={`${categoryLabel(s.category)} · ${s.pets.map((p) => p.name).join(', ') || 'Household'}`}
                  illustration={categoryIllustration(s.category)}
                  quantity={quantityText(s.usableQuantity, s.unit)}
                  alert={itemBadge(s)}
                  onPress={() => router.push(`/supplies/${s.id}`)}
                />
              ))}
            </>
          )}
        </>
      )}
    </TabScreen>
  );
}

const styles = StyleSheet.create({
  skeletons: { gap: space[3] },
});

import { localDate } from '@pawcare/core';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { RecordHero } from '@/components/care-cards';
import { NotFound } from '@/components/not-found';
import {
  ArchiveSheet,
  DisposeAdjustSheet,
  RestockSheet,
  ReverseSheet,
  SupplyMenuSheet,
  UseSheet,
} from '@/components/supply-sheets';
import { StatusBadge, TypeTag } from '@/components/ui/badges';
import { Button } from '@/components/ui/button';
import { Banner, Skeleton, useToast } from '@/components/ui/feedback';
import { DetailHeader } from '@/components/ui/header';
import { BatchRow, Card, LedgerRow, StatPill } from '@/components/ui/rows';
import { StackScreen, WrapRow } from '@/components/ui/screen';
import { SectionHeader } from '@/components/ui/section-header';
import { useLiveQuery, type InventoryCategory, type StockActivityEntry } from '@/data';
import { formatDate } from '@/lib/format';
import { activityRow } from '@/lib/supplies/activity';
import { batchName, categoryLabel, quantityText, unitText } from '@/lib/supplies/labels';
import { GENERIC_ERROR, liveView } from '@/lib/supplies/screen-error';
import { batchExpiryText, batchStatus, supplyBanners } from '@/lib/supplies/status';
import { INVENTORY_TABLES } from '@/lib/supplies/tables';
import { useOwnerDay } from '@/lib/supplies/use-owner-day';
import { color as palette, space } from '@/theme/tokens';

const TINT: Record<InventoryCategory, string> = {
  MEDICATION: palette.kind.prescription,
  FOOD: palette.tint.yellow,
  SUPPLEMENT: palette.tint.pink,
  SUPPLY: palette.bg.surface,
};

const ACTIVITY_PAGE = 20;

export type SupplySheet =
  'menu' | 'restock' | 'use' | 'dispose' | 'adjust' | 'reverse' | 'archive' | null;

/**
 * Figma: 60 Supplies / Item detail (Default, Low stock, Archived), Restock, Use, Dispose or
 * adjust, Reverse and Archive item, on the phone database (IN-02-APP … IN-04-APP). Every change is
 * a new ledger entry; nothing here is triggered by a dose log or a reminder.
 */
export default function SupplyDetailScreen() {
  const { id, sheet: initialSheet } = useLocalSearchParams<{ id: string; sheet?: string }>();
  const toast = useToast();
  const day = useOwnerDay();
  const [attempt, setAttempt] = useState(0);
  const [pages, setPages] = useState(1);
  const [sheet, setSheet] = useState<SupplySheet>(initialSheet === 'restock' ? 'restock' : null);
  const [entry, setEntry] = useState<StockActivityEntry | null>(null);

  const live = useLiveQuery(
    INVENTORY_TABLES,
    async (data) => {
      const [item, owner] = await Promise.all([data.inventory.get(id), data.owner.get()]);
      const activity: StockActivityEntry[] = [];
      let cursor: string | undefined;
      let more = false;
      for (let page = 0; page < pages; page++) {
        const result = await data.inventory.activity({
          itemId: id,
          limit: ACTIVITY_PAGE,
          cursor,
        });
        activity.push(...result.data);
        cursor = result.nextCursor ?? undefined;
        more = cursor !== undefined;
        if (!more) break;
      }
      return { item, activity, more, zone: owner.timeZone };
    },
    [id, day, attempt, pages],
  );
  const view = liveView(live);

  if (view.state === 'loading') {
    return (
      <StackScreen gap={space[3]} header={<DetailHeader title="Supply" />}>
        <Skeleton shape="block" height={160} />
        <Skeleton shape="block" height={64} />
        <Skeleton shape="block" height={120} />
      </StackScreen>
    );
  }
  if (view.state === 'not-found') return <NotFound title="Supply" />;
  if (view.state === 'error') {
    return (
      <StackScreen gap={space[3]} header={<DetailHeader title="Supply" />}>
        <Banner
          tone="danger"
          title="Couldn’t load this supply"
          body={GENERIC_ERROR}
          actionLabel="Try again"
          onAction={() => setAttempt((n) => n + 1)}
        />
      </StackScreen>
    );
  }

  const { item, activity, more, zone } = view.data;
  const archived = item.archivedAt !== null;
  const today = localDate(zone);
  const withStock = item.batches.filter((b) => b.remainingQuantity > 0);
  const users = item.pets.map((p) => p.name).join(', ');
  const close = () => setSheet(null);

  return (
    <StackScreen
      gap={space[3]}
      header={
        <DetailHeader
          title="Supply"
          action={
            archived
              ? undefined
              : {
                  icon: 'more-horizontal',
                  label: 'More actions',
                  onPress: () => setSheet('menu'),
                }
          }
        />
      }
    >
      {view.refreshFailed ? (
        <Banner
          tone="danger"
          body="Couldn’t refresh this supply."
          actionLabel="Try again"
          onAction={() => setAttempt((n) => n + 1)}
        />
      ) : null}
      {archived ? (
        <Banner
          tone="neutral"
          title={`Archived on ${formatDate(localDate(zone, new Date(item.archivedAt as string)))}`}
          body="Archived items keep their history. Stock was 0 when archived."
        />
      ) : null}
      <RecordHero
        tint={TINT[item.category]}
        muted={archived}
        tags={
          <>
            <TypeTag label={categoryLabel(item.category)} />
            {archived ? <StatusBadge status="archived" /> : null}
          </>
        }
        title={item.name}
        body={`Used by ${users || 'the household'} · counted in ${unitText(item.unit, 2)}`}
      />
      <View style={styles.stats}>
        <StatPill label="Physical" value={quantityText(item.physicalQuantity, item.unit)} />
        <StatPill label="Usable" value={quantityText(item.usableQuantity, item.unit)} />
        <StatPill
          label="Alert at"
          value={
            item.lowStockThreshold !== null
              ? quantityText(item.lowStockThreshold, item.unit)
              : 'Not set'
          }
        />
      </View>
      {supplyBanners(item).map((b) =>
        b.kind === 'no-stock' ? (
          <Banner
            key="no-stock"
            tone="info"
            title="No stock yet"
            body="Restock to add your first batch."
            actionLabel="Restock"
            onAction={() => setSheet('restock')}
          />
        ) : b.kind === 'low-stock' ? (
          <Banner
            key="low-stock"
            tone="warning"
            title="Low stock"
            body={`${quantityText(b.usable, item.unit)} usable left, at or below your alert of ${quantityText(b.threshold, item.unit)}.`}
            actionLabel="Restock"
            onAction={() => setSheet('restock')}
          />
        ) : (
          <Banner
            key={b.batchId}
            tone="danger"
            title="Expired batch"
            body={`${batchName(b.label)} expired on ${formatDate(b.expiresOn)}. Expired stock can’t be used.`}
            actionLabel="Dispose"
            onAction={() => setSheet('dispose')}
          />
        ),
      )}
      {!archived ? (
        <WrapRow>
          <Button
            label="Restock"
            icon="plus"
            size="small"
            variant="secondary"
            onPress={() => setSheet('restock')}
          />
          <Button
            label="Use"
            icon="minus"
            size="small"
            variant="secondary"
            disabled={item.usableQuantity <= 0}
            onPress={() => setSheet('use')}
          />
          <Button
            label="Dispose"
            icon="trash"
            size="small"
            variant="secondary"
            disabled={withStock.length === 0}
            onPress={() => setSheet('dispose')}
          />
          <Button
            label="Adjust"
            icon="sliders"
            size="small"
            variant="secondary"
            onPress={() => setSheet('adjust')}
          />
        </WrapRow>
      ) : null}
      {withStock.length ? (
        <>
          <SectionHeader title="Batches" />
          {withStock.map((b) => (
            <BatchRow
              key={b.id}
              label={batchName(b.batchLabel)}
              expiry={batchExpiryText(b)}
              quantity={quantityText(b.remainingQuantity, item.unit)}
              status={batchStatus(b)}
            />
          ))}
        </>
      ) : null}
      <SectionHeader title="Activity" />
      <Card padded="ledger">
        {activity.map((e) => {
          const row = activityRow(e, item.unit, zone);
          return (
            <LedgerRow
              key={row.id}
              type={row.type}
              detail={row.detail}
              quantity={row.quantity}
              onPress={
                archived || !row.tappable
                  ? undefined
                  : () => {
                      if (row.reversed) {
                        toast.show('This entry was already reversed.', 'info');
                        return;
                      }
                      setEntry(e);
                      setSheet('reverse');
                    }
              }
            />
          );
        })}
      </Card>
      {more ? (
        <Button label="Show more" variant="ghost" block onPress={() => setPages((n) => n + 1)} />
      ) : null}

      <SupplyMenuSheet
        visible={sheet === 'menu'}
        title={item.name}
        onEdit={() => {
          close();
          router.push(`/supplies/${item.id}/edit`);
        }}
        onArchive={() => setSheet('archive')}
        onClose={close}
      />
      {!archived ? (
        <>
          <RestockSheet visible={sheet === 'restock'} item={item} today={today} onClose={close} />
          <UseSheet visible={sheet === 'use'} item={item} onClose={close} />
          <DisposeAdjustSheet
            visible={sheet === 'dispose' || sheet === 'adjust'}
            item={item}
            mode={sheet === 'adjust' ? 'adjust' : 'dispose'}
            onModeChange={setSheet}
            onClose={close}
          />
          <ReverseSheet
            visible={sheet === 'reverse'}
            item={item}
            entry={entry}
            zone={zone}
            onAdjustInstead={() => setSheet('adjust')}
            onClose={close}
          />
          <ArchiveSheet
            visible={sheet === 'archive'}
            item={item}
            onDispose={() => setSheet('dispose')}
            onClose={close}
          />
        </>
      ) : null}
    </StackScreen>
  );
}

const styles = StyleSheet.create({
  stats: { flexDirection: 'row', gap: space[2] + 2 },
});

import type { InventoryItem, InventoryItemDetail, StockBatch } from '../../data/types';
import { formatDate } from '../format';

/** The one badge a supply row shows, most urgent first (IN-04). */
export type SupplyBadge = 'low-stock' | 'expired' | 'expiring';

export type BatchBadge = 'usable' | 'expiring' | 'expired' | 'unknown-expiry';

export type SupplyBanner =
  | { kind: 'no-stock' }
  | { kind: 'low-stock'; usable: number; threshold: number }
  | { kind: 'expired-batch'; batchId: string; label: string | null; expiresOn: string };

/**
 * Low stock, then expired stock (physical above usable), then stock expiring soon. An archived
 * supply holds no stock and shows none.
 */
export function itemBadge(item: InventoryItem): SupplyBadge | undefined {
  if (item.archivedAt !== null) return undefined;
  if (item.lowStock) return 'low-stock';
  if (item.physicalQuantity > item.usableQuantity) return 'expired';
  if (item.expiresSoon) return 'expiring';
  return undefined;
}

export function batchStatus(batch: StockBatch): BatchBadge {
  if (batch.status === 'EXPIRED') return 'expired';
  if (batch.status === 'UNKNOWN_EXPIRY') return 'unknown-expiry';
  return batch.expiresSoon ? 'expiring' : 'usable';
}

/** "Expired 3 Dec 2026", "Expires 20 Dec 2026" or "No expiry date". */
export function batchExpiryText(batch: StockBatch): string {
  if (batch.expiresOn === null) return 'No expiry date';
  return `${batch.status === 'EXPIRED' ? 'Expired' : 'Expires'} ${formatDate(batch.expiresOn)}`;
}

/** The supply page's banners: no stock yet, low stock, then one per expired batch. */
export function supplyBanners(item: InventoryItemDetail): SupplyBanner[] {
  if (item.archivedAt !== null) return [];
  if (item.physicalQuantity === 0) return [{ kind: 'no-stock' }];
  const banners: SupplyBanner[] = [];
  if (item.lowStock && item.lowStockThreshold !== null) {
    banners.push({
      kind: 'low-stock',
      usable: item.usableQuantity,
      threshold: item.lowStockThreshold,
    });
  }
  for (const b of item.batches) {
    if (b.status === 'EXPIRED' && b.remainingQuantity > 0 && b.expiresOn !== null) {
      banners.push({
        kind: 'expired-batch',
        batchId: b.id,
        label: b.batchLabel,
        expiresOn: b.expiresOn,
      });
    }
  }
  return banners;
}

export function firstLowSupply(items: InventoryItem[]): InventoryItem | undefined {
  return items.find((i) => i.lowStock);
}

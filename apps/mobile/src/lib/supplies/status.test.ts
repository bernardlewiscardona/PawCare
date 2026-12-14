import { describe, expect, it } from 'vitest';
import type { InventoryItem, InventoryItemDetail, StockBatch } from '../../data/types';
import { batchExpiryText, batchStatus, firstLowSupply, itemBadge, supplyBanners } from './status';

const item = (over: Partial<InventoryItem> = {}): InventoryItem => ({
  id: 'i1',
  name: 'Pills',
  category: 'MEDICATION',
  unit: 'TABLET',
  pets: [],
  physicalQuantity: 10,
  usableQuantity: 10,
  lowStockThreshold: null,
  expiryLeadDays: 7,
  lowStock: false,
  archivedAt: null,
  expiresSoon: false,
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const batch = (over: Partial<StockBatch> = {}): StockBatch => ({
  id: 'b1',
  batchLabel: 'A12',
  expiresOn: '2026-12-20',
  remainingQuantity: 5,
  status: 'USABLE',
  expiresSoon: false,
  ...over,
});

const detail = (
  over: Partial<InventoryItem> = {},
  batches: StockBatch[] = [batch()],
): InventoryItemDetail => ({ ...item(over), batches, prescriptions: [] });

describe('itemBadge', () => {
  it('puts low stock first, then expired, then expiring', () => {
    expect(itemBadge(item({ lowStock: true, usableQuantity: 2, expiresSoon: true }))).toBe(
      'low-stock',
    );
    expect(itemBadge(item({ usableQuantity: 4, expiresSoon: true }))).toBe('expired');
    expect(itemBadge(item({ expiresSoon: true }))).toBe('expiring');
    expect(itemBadge(item())).toBeUndefined();
  });

  it('shows nothing on an archived supply', () => {
    expect(
      itemBadge(
        item({ archivedAt: '2026-12-02T00:00:00.000Z', physicalQuantity: 0, usableQuantity: 0 }),
      ),
    ).toBeUndefined();
  });
});

describe('batchStatus and batchExpiryText', () => {
  it('maps the data layer status', () => {
    expect(batchStatus(batch({ status: 'EXPIRED', expiresOn: '2026-12-03' }))).toBe('expired');
    expect(batchStatus(batch({ expiresSoon: true }))).toBe('expiring');
    expect(batchStatus(batch({ status: 'UNKNOWN_EXPIRY', expiresOn: null }))).toBe(
      'unknown-expiry',
    );
    expect(batchStatus(batch())).toBe('usable');
  });

  it('writes the date line', () => {
    expect(batchExpiryText(batch({ status: 'EXPIRED', expiresOn: '2026-12-03' }))).toBe(
      'Expired 3 Dec 2026',
    );
    expect(batchExpiryText(batch())).toBe('Expires 20 Dec 2026');
    expect(batchExpiryText(batch({ status: 'UNKNOWN_EXPIRY', expiresOn: null }))).toBe(
      'No expiry date',
    );
  });
});

describe('supplyBanners', () => {
  it('says there is no stock yet', () => {
    expect(supplyBanners(detail({ physicalQuantity: 0, usableQuantity: 0 }, []))).toEqual([
      { kind: 'no-stock' },
    ]);
  });

  it('warns about low stock with the usable quantity and threshold', () => {
    expect(
      supplyBanners(detail({ lowStock: true, usableQuantity: 2, lowStockThreshold: 3 })),
    ).toEqual([{ kind: 'low-stock', usable: 2, threshold: 3 }]);
  });

  it('adds one banner per expired batch', () => {
    const banners = supplyBanners(
      detail({ physicalQuantity: 9, usableQuantity: 5 }, [
        batch({ id: 'x', batchLabel: null, status: 'EXPIRED', expiresOn: '2026-12-01' }),
        batch({ id: 'y', batchLabel: 'B', status: 'EXPIRED', expiresOn: '2026-12-02' }),
        batch(),
      ]),
    );
    expect(banners).toEqual([
      { kind: 'expired-batch', batchId: 'x', label: null, expiresOn: '2026-12-01' },
      { kind: 'expired-batch', batchId: 'y', label: 'B', expiresOn: '2026-12-02' },
    ]);
  });

  it('shows none on an archived supply', () => {
    expect(
      supplyBanners(
        detail(
          { archivedAt: '2026-12-02T00:00:00.000Z', physicalQuantity: 0, usableQuantity: 0 },
          [],
        ),
      ),
    ).toEqual([]);
  });
});

describe('firstLowSupply', () => {
  it('picks the first low supply in list order', () => {
    const a = item({ id: 'a' });
    const b = item({ id: 'b', lowStock: true });
    const c = item({ id: 'c', lowStock: true });
    expect(firstLowSupply([a, b, c])?.id).toBe('b');
    expect(firstLowSupply([a])).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { setupInventory } from './inventory-test-setup';

type Setup = Awaited<ReturnType<typeof setupInventory>>;

// NOW is 2026-12-11T02:00Z; the owner is in Asia/Manila, so today is 2026-12-11.
const pills = (data: Setup, initialQuantity?: number) =>
  data.inventory.create({ name: 'Pills', category: 'MEDICATION', unit: 'TABLET', initialQuantity });

describe('get with includeEmptyBatches (IN-03-APP)', () => {
  it('returns a zero opening batch only when asked', async () => {
    const data = await setupInventory();
    const item = await pills(data);
    expect((await data.inventory.get(item.id)).batches).toEqual([]);
    expect((await data.inventory.get(item.id, { includeEmptyBatches: true })).batches).toEqual([
      {
        id: expect.any(String),
        batchLabel: null,
        expiresOn: null,
        remainingQuantity: 0,
        status: 'UNKNOWN_EXPIRY',
        expiresSoon: false,
      },
    ]);
  });

  it('keeps batch order with emptied batches mixed in', async () => {
    const data = await setupInventory();
    const item = await pills(data, 2);
    await data.inventory.restock({ itemId: item.id, quantity: 3, expiresOn: '2026-12-20' });
    const soon = await data.inventory.restock({
      itemId: item.id,
      quantity: 4,
      expiresOn: '2026-12-13',
    });
    const early = soon.batches.find((b) => b.expiresOn === '2026-12-13')!;
    await data.inventory.use({ itemId: item.id, quantity: 4, batchId: early.id });

    const withEmpty = await data.inventory.get(item.id, { includeEmptyBatches: true });
    expect(withEmpty.batches.map((b) => [b.expiresOn, b.remainingQuantity, b.expiresSoon])).toEqual(
      [
        ['2026-12-13', 0, false],
        ['2026-12-20', 3, false],
        [null, 2, false],
      ],
    );
    expect((await data.inventory.get(item.id)).batches.map((b) => b.expiresOn)).toEqual([
      '2026-12-20',
      null,
    ]);
  });

  it('lets adjust raise an emptied batch read this way', async () => {
    const data = await setupInventory();
    const item = await pills(data);
    const [opening] = (await data.inventory.get(item.id, { includeEmptyBatches: true })).batches;
    const adjusted = await data.inventory.adjust({
      itemId: item.id,
      batchId: opening!.id,
      change: '+2',
      reason: 'Recount',
    });
    expect(adjusted.batches).toEqual([
      expect.objectContaining({ id: opening!.id, remainingQuantity: 2 }),
    ]);
  });

  it("reads an archived supply's empty batches", async () => {
    const data = await setupInventory();
    const item = await pills(data);
    await data.inventory.archive({ id: item.id, version: item.version });
    expect((await data.inventory.get(item.id, { includeEmptyBatches: true })).batches).toHaveLength(
      1,
    );
  });
});

import { describe, expect, it } from 'vitest';
import { setupInventory } from './inventory-test-setup';

type Setup = Awaited<ReturnType<typeof setupInventory>>;

// NOW is 2026-12-11T02:00Z; the owner is in Asia/Manila, so today is 2026-12-11.
const pills = (data: Setup, expiryLeadDays?: 7 | 30) =>
  data.inventory.create({ name: 'Pills', category: 'MEDICATION', unit: 'TABLET', expiryLeadDays });

describe('expiresSoon on items (IN-04-APP)', () => {
  it('is true when a batch with stock is within the lead', async () => {
    const data = await setupInventory();
    const item = await pills(data);
    await data.inventory.restock({ itemId: item.id, quantity: 5, expiresOn: '2026-12-15' });
    expect((await data.inventory.get(item.id)).expiresSoon).toBe(true);
    expect((await data.inventory.list()).data[0]!.expiresSoon).toBe(true);
  });

  it('is false when the only dated batch is outside the lead, until the lead grows', async () => {
    const data = await setupInventory();
    const item = await pills(data, 7);
    await data.inventory.restock({ itemId: item.id, quantity: 5, expiresOn: '2026-12-30' });
    expect((await data.inventory.get(item.id)).expiresSoon).toBe(false);
    const updated = await data.inventory.update({
      id: item.id,
      version: item.version,
      expiryLeadDays: 30,
    });
    expect(updated.expiresSoon).toBe(true);
  });

  it('is false for an expired batch, an undated batch and an emptied batch', async () => {
    const data = await setupInventory();
    const item = await pills(data);
    await data.inventory.restock({
      itemId: item.id,
      quantity: 2,
      expiresOn: '2026-12-01',
      confirmExpired: true,
    });
    await data.inventory.restock({ itemId: item.id, quantity: 2 });
    const soon = await data.inventory.restock({
      itemId: item.id,
      quantity: 3,
      expiresOn: '2026-12-14',
    });
    expect(soon.expiresSoon).toBe(true);
    const batch = soon.batches.find((b) => b.expiresOn === '2026-12-14')!;
    await data.inventory.dispose({
      itemId: item.id,
      batchId: batch.id,
      quantity: 3,
      reason: 'Spilled',
    });
    expect((await data.inventory.get(item.id)).expiresSoon).toBe(false);
  });

  it('is carried on a write result', async () => {
    const data = await setupInventory();
    const item = await pills(data);
    expect(item.expiresSoon).toBe(false);
    const restocked = await data.inventory.restock({
      itemId: item.id,
      quantity: 1,
      expiresOn: '2026-12-12',
    });
    expect(restocked.expiresSoon).toBe(true);
  });

  it('is false once archived', async () => {
    const data = await setupInventory();
    const item = await pills(data);
    const restocked = await data.inventory.restock({
      itemId: item.id,
      quantity: 1,
      expiresOn: '2026-12-12',
    });
    await data.inventory.use({ itemId: item.id, quantity: 1 });
    const archived = await data.inventory.archive({ id: item.id, version: restocked.version });
    expect(archived.expiresSoon).toBe(false);
    expect((await data.inventory.get(item.id)).expiresSoon).toBe(false);
  });
});

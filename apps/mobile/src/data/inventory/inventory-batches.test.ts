import { describe, expect, it } from 'vitest';
import { createInventoryRepository } from './inventory-repository';
import { addBatch, setupInventory } from './inventory-test-setup';

// NOW is 2026-12-11T02:00:00Z and the owner lives in Asia/Manila: today is 2026-12-11.
const LATER = new Date('2026-12-11T17:00:00Z'); // 12 Dec in Manila, still 11 Dec in UTC

async function setupFood() {
  const data = await setupInventory();
  const item = await data.inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
  return { ...data, item };
}

async function addThreeBatches(data: Awaited<ReturnType<typeof setupFood>>) {
  const { db, ownerId, item } = data;
  await addBatch(db, ownerId, item.id, { quantityMilli: 500 });
  await addBatch(db, ownerId, item.id, { quantityMilli: 2000, expiresOn: '2026-12-11' });
  await addBatch(db, ownerId, item.id, { quantityMilli: 1000, expiresOn: '2026-12-10' });
}

describe('inventory: batches and usable quantity', () => {
  it('splits physical and usable quantity by expiry', async () => {
    const data = await setupFood();
    await addThreeBatches(data);
    const item = await data.inventory.get(data.item.id);
    expect(item.physicalQuantity).toBe(3.5);
    expect(item.usableQuantity).toBe(2.5);
    const listed = (await data.inventory.list()).data[0]!;
    expect(listed.physicalQuantity).toBe(3.5);
    expect(listed.usableQuantity).toBe(2.5);
  });

  it('lists each remaining batch with its status, earliest expiry first and unknown last', async () => {
    const data = await setupFood();
    await addThreeBatches(data);
    const { batches } = await data.inventory.get(data.item.id);
    expect(batches).toEqual([
      {
        id: expect.any(String),
        batchLabel: null,
        expiresOn: '2026-12-10',
        remainingQuantity: 1,
        status: 'EXPIRED',
        expiresSoon: false,
      },
      {
        id: expect.any(String),
        batchLabel: null,
        expiresOn: '2026-12-11',
        remainingQuantity: 2,
        status: 'USABLE',
        expiresSoon: true,
      },
      {
        id: expect.any(String),
        batchLabel: null,
        expiresOn: null,
        remainingQuantity: 0.5,
        status: 'UNKNOWN_EXPIRY',
        expiresSoon: false,
      },
    ]);
  });

  it('leaves out empty batches, such as a zero opening', async () => {
    const data = await setupFood();
    expect((await data.inventory.get(data.item.id)).batches).toEqual([]);
  });

  it('keeps batches with the same label apart', async () => {
    const { db, ownerId, item, inventory } = await setupFood();
    await addBatch(db, ownerId, item.id, {
      quantityMilli: 1000,
      batchLabel: 'Lot A',
      expiresOn: '2027-03-01',
    });
    await addBatch(db, ownerId, item.id, {
      quantityMilli: 1000,
      batchLabel: 'Lot A',
      expiresOn: '2026-12-01',
    });
    const { batches } = await inventory.get(item.id);
    expect(batches.map((b) => [b.batchLabel, b.expiresOn, b.status])).toEqual([
      ['Lot A', '2026-12-01', 'EXPIRED'],
      ['Lot A', '2027-03-01', 'USABLE'],
    ]);
  });

  it('orders same-day batches by creation, then ID', async () => {
    const { db, ownerId, item, inventory } = await setupFood();
    const newer = await addBatch(db, ownerId, item.id, {
      quantityMilli: 1000,
      expiresOn: '2027-01-01',
      createdAt: '2026-12-11T02:00:01.000Z',
    });
    const older = await addBatch(db, ownerId, item.id, {
      quantityMilli: 1000,
      expiresOn: '2027-01-01',
      createdAt: '2026-12-11T02:00:00.000Z',
    });
    const { batches } = await inventory.get(item.id);
    expect(batches.map((b) => b.id)).toEqual([older, newer]);
  });

  it('judges expiry by the owner’s date, not UTC', async () => {
    const { db, deps, ownerId, item, inventory } = await setupFood();
    await addBatch(db, ownerId, item.id, { quantityMilli: 1000, expiresOn: '2026-12-11' });
    const later = createInventoryRepository(db, { ...deps, now: () => LATER }, ownerId);

    const now = await inventory.get(item.id);
    expect(now.batches[0]!.status).toBe('USABLE');
    expect(now.usableQuantity).toBe(1);

    const afterMidnight = await later.get(item.id);
    expect(afterMidnight.batches[0]!.status).toBe('EXPIRED');
    expect(afterMidnight.usableQuantity).toBe(0);
    expect(afterMidnight.physicalQuantity).toBe(1);
    expect((await later.list()).data[0]!.usableQuantity).toBe(0);
  });

  it('follows a change of the owner’s zone', async () => {
    const { db, deps, ownerId, item, owner } = await setupFood();
    await addBatch(db, ownerId, item.id, { quantityMilli: 1000, expiresOn: '2026-12-11' });
    const later = createInventoryRepository(db, { ...deps, now: () => LATER }, ownerId);
    const profile = await owner.get();
    await owner.update({ version: profile.version, timeZone: 'America/Los_Angeles' });
    // 09:00 on 11 Dec in Los Angeles.
    expect((await later.get(item.id)).batches[0]!.status).toBe('USABLE');
  });
});

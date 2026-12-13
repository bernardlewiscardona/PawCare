import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { CURSOR_MESSAGE, PAGE_SIZE_MESSAGE } from '../paging';
import type { InventoryItem } from '../types';
import {
  addOtherOwnerItem,
  archivePet,
  fieldsOf,
  rejection,
  setupInventory,
} from './inventory-test-setup';

describe('inventory: get', () => {
  it("answers an unknown, malformed or another owner's item as not found", async () => {
    const { inventory, db } = await setupInventory();
    const other = await addOtherOwnerItem(db);
    for (const id of [other.itemId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      const e = await rejection(inventory.get(id));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
      expect(e.details).toBeNull();
    }
  });
});

describe('inventory: list', () => {
  it('sorts by name, case-insensitive, with the ID as tiebreak, and pages', async () => {
    const { inventory } = await setupInventory();
    const names = ['kibble', 'Apple chews', 'Kibble', 'bandage', 'Kibble'];
    const created: InventoryItem[] = [];
    for (const name of names) {
      created.push(await inventory.create({ name, category: 'FOOD', unit: 'GRAM' }));
    }
    const all = await inventory.list({ limit: 100 });
    expect(all.nextCursor).toBeNull();
    const kibbles = created
      .filter((i) => i.name.toLowerCase() === 'kibble')
      .map((i) => i.id)
      .sort();
    expect(all.data.map((i) => i.name)).toEqual([
      'Apple chews',
      'bandage',
      ...kibbles.map((id) => created.find((i) => i.id === id)!.name),
    ]);
    expect(all.data.slice(2).map((i) => i.id)).toEqual(kibbles);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await inventory.list({ limit: 2, cursor });
      expect(page.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.data.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all.data.map((i) => i.id));
  });

  it('defaults to 20 a page and allows at most 100', async () => {
    const { inventory } = await setupInventory();
    for (let n = 0; n < 21; n += 1) {
      await inventory.create({
        name: `Item ${String(n).padStart(2, '0')}`,
        category: 'SUPPLY',
        unit: 'PIECE',
      });
    }
    const first = await inventory.list();
    expect(first.data).toHaveLength(20);
    expect(first.nextCursor).toBe(first.data[19]!.id);
    const e = await rejection(inventory.list({ limit: 101 }));
    expect(fieldsOf(e)).toEqual({ limit: [PAGE_SIZE_MESSAGE] });
  });

  it('refuses an unknown or malformed pet', async () => {
    const { inventory } = await setupInventory();
    for (const petId of ['01900000-0000-7000-8000-0000000000ff', 'nope']) {
      const e = await rejection(inventory.list({ petId }));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
    }
  });

  it("lists a pet's items, archived pets included", async () => {
    const { inventory, rex, mochi, db } = await setupInventory();
    const shared = await inventory.create({
      name: 'Shampoo',
      category: 'SUPPLY',
      unit: 'MILLILITER',
      petIds: [rex.id, mochi.id],
    });
    const rexOnly = await inventory.create({
      name: 'Dog food',
      category: 'FOOD',
      unit: 'GRAM',
      petIds: [rex.id],
    });
    await inventory.create({ name: 'Litter', category: 'SUPPLY', unit: 'PIECE' });
    expect((await inventory.list({ petId: rex.id })).data.map((i) => i.id)).toEqual([
      rexOnly.id,
      shared.id,
    ]);
    expect((await inventory.list({ petId: mochi.id })).data.map((i) => i.id)).toEqual([shared.id]);
    await archivePet(db, mochi.id);
    const archived = await inventory.list({ petId: mochi.id });
    expect(archived.data[0]!.pets).toContainEqual({ id: mochi.id, name: 'Mochi', archived: true });
    expect((await inventory.list()).data).toHaveLength(3);
  });

  it("never lists another owner's items, and refuses their pet", async () => {
    const { inventory, db } = await setupInventory();
    const other = await addOtherOwnerItem(db);
    await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const page = await inventory.list();
    expect(page.data.map((i) => i.name)).toEqual(['Kibble']);
    const e = await rejection(inventory.list({ petId: other.petId }));
    expect(e.code).toBe(ErrorCode.NOT_FOUND);
    const theirCursor = await rejection(inventory.list({ cursor: other.itemId }));
    expect(fieldsOf(theirCursor)).toEqual({ cursor: [CURSOR_MESSAGE] });
  });

  it('refuses a cursor that is not on this list', async () => {
    const { inventory, rex } = await setupInventory();
    const item = await inventory.create({ name: 'Kibble', category: 'FOOD', unit: 'GRAM' });
    const e = await rejection(inventory.list({ petId: rex.id, cursor: item.id }));
    expect(fieldsOf(e)).toEqual({ cursor: [CURSOR_MESSAGE] });
  });
});

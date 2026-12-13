import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { INVALID, NOT_ALLOWED, VERSION } from '../shape';
import { createInventoryRepository } from './inventory-repository';
import {
  NOW,
  addOtherOwnerItem,
  archivePet,
  fieldsOf,
  rejection,
  setupInventory,
} from './inventory-test-setup';

const LATER = new Date('2026-12-12T03:00:00Z');
const STALE = 'This item was changed elsewhere. Review the latest version and try again.';
const UNIT_FIXED = "The unit can't change once an item has stock records. Add a new item instead.";

async function setup() {
  const data = await setupInventory();
  const item = await data.inventory.create({
    name: 'Kibble',
    category: 'FOOD',
    unit: 'GRAM',
    initialQuantity: 500,
    petIds: [data.rex.id],
  });
  const later = createInventoryRepository(
    data.db,
    { ...data.deps, now: () => LATER },
    data.ownerId,
  );
  return { ...data, item, later };
}

describe('inventory: update', () => {
  it('changes the name, category and pet links and bumps the version', async () => {
    const { later, item, mochi, db } = await setup();
    const updated = await later.update({
      id: item.id,
      version: 1,
      name: ' Wet food ',
      category: 'SUPPLEMENT',
      petIds: [mochi.id],
    });
    expect(updated).toEqual({
      ...item,
      name: 'Wet food',
      category: 'SUPPLEMENT',
      pets: [{ id: mochi.id, name: 'Mochi', archived: false }],
      version: 2,
      updatedAt: LATER.toISOString(),
    });
    const { batches: _batches, prescriptions: _prescriptions, ...read } = await later.get(item.id);
    expect(read).toEqual(updated);
    const log = await db.read((c) =>
      c.get(
        `SELECT entity_type, entity_id, entity_version, action, fields FROM change_log
         ORDER BY rowid DESC LIMIT 1`,
      ),
    );
    expect(log).toEqual({
      entity_type: 'inventory_item',
      entity_id: item.id,
      entity_version: 2,
      action: 'inventory_item.updated',
      fields: '["name","category","petIds"]',
    });
  });

  it('can clear every pet link', async () => {
    const { later, item } = await setup();
    expect((await later.update({ id: item.id, version: 1, petIds: [] })).pets).toEqual([]);
  });

  it('keeps the unit: the same unit is no change, another is refused', async () => {
    const { later, item } = await setup();
    const same = await later.update({ id: item.id, version: 1, unit: 'GRAM', name: 'Dry food' });
    expect(same).toMatchObject({ unit: 'GRAM', name: 'Dry food', version: 2 });
    const e = await rejection(later.update({ id: item.id, version: 2, unit: 'MILLILITER' }));
    expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(fieldsOf(e)).toEqual({ unit: [UNIT_FIXED] });
    expect((await later.get(item.id)).unit).toBe('GRAM');
  });

  it('refuses a stale version even when nothing would change', async () => {
    const { later, item } = await setup();
    const current = await later.update({ id: item.id, version: 1, name: 'Dry food' });
    const e = await rejection(later.update({ id: item.id, version: 1, name: 'Dry food' }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.details).toEqual({ current });
  });

  it('writes nothing when nothing changed', async () => {
    const { later, item, rex, db } = await setup();
    const before = await db.read((c) =>
      c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'),
    );
    const same = await later.update({
      id: item.id,
      version: 1,
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      petIds: [rex.id, rex.id],
    });
    expect(same).toEqual(item);
    const after = await db.read((c) =>
      c.get<{ n: number }>('SELECT count(*) AS n FROM change_log'),
    );
    expect(after).toEqual(before);
  });

  it('refuses a stale version with the current item', async () => {
    const { later, item } = await setup();
    const current = await later.update({ id: item.id, version: 1, name: 'Dry food' });
    const e = await rejection(later.update({ id: item.id, version: 1, name: 'Wet food' }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.message).toBe(STALE);
    expect(e.details).toEqual({ current });
  });

  it('checks the stale version before the field rules', async () => {
    const { later, item } = await setup();
    await later.update({ id: item.id, version: 1, name: 'Dry food' });
    const e = await rejection(later.update({ id: item.id, version: 1, name: '' }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
  });

  it('keeps a link to a pet archived later, but refuses a new archived pet', async () => {
    const { later, item, rex, mochi, db } = await setup();
    await archivePet(db, rex.id);
    const kept = await later.update({
      id: item.id,
      version: 1,
      name: 'Dry food',
      petIds: [rex.id],
    });
    expect(kept.pets).toEqual([{ id: rex.id, name: 'Rex', archived: true }]);
    await archivePet(db, mochi.id);
    const e = await rejection(
      later.update({ id: item.id, version: 2, petIds: [rex.id, mochi.id] }),
    );
    expect(e.code).toBe(ErrorCode.NOT_FOUND);
  });

  it("answers another owner's item or pet as not found", async () => {
    const { later, item, db } = await setup();
    const other = await addOtherOwnerItem(db);
    const theirs = await rejection(later.update({ id: other.itemId, version: 1, name: 'Mine' }));
    expect(theirs.code).toBe(ErrorCode.NOT_FOUND);
    expect(theirs.details).toBeNull();
    const theirPet = await rejection(
      later.update({ id: item.id, version: 1, petIds: [other.petId] }),
    );
    expect(theirPet.code).toBe(ErrorCode.NOT_FOUND);
    const unknown = await rejection(
      later.update({ id: '01900000-0000-7000-8000-0000000000ff', version: 1, name: 'X' }),
    );
    expect(unknown.code).toBe(ErrorCode.NOT_FOUND);
    const malformed = await rejection(later.update({ id: 'nope', version: 1, name: 'X' }));
    expect(malformed.code).toBe(ErrorCode.NOT_FOUND);
    expect((await later.get(item.id)).version).toBe(1);
  });

  it('keeps an archived item read-only, as an archived pet is', async () => {
    const { later, item, db } = await setup();
    // Items are archived by IN-04; until then only the database can do it.
    await db.write(['inventory_items'], (c) =>
      c.run('UPDATE inventory_items SET archived_at = ? WHERE id = ?', [
        NOW.toISOString(),
        item.id,
      ]),
    );
    const e = await rejection(later.update({ id: item.id, version: 1, name: 'Dry food' }));
    expect(e.code).toBe(ErrorCode.NOT_FOUND);
    expect(e.details).toBeNull();
    const kept = await later.get(item.id);
    expect(kept).toMatchObject({ name: 'Kibble', version: 1 });
  });

  it('checks the shape first', async () => {
    const { later } = await setup();
    const e = await rejection(
      later.update({ id: 5, version: 0, name: null, petIds: null, initialQuantity: 3 } as never),
    );
    expect(fieldsOf(e)).toEqual({
      id: [INVALID],
      version: [VERSION],
      name: [INVALID],
      petIds: [INVALID],
      initialQuantity: [NOT_ALLOWED],
    });
  });

  it('lists every field error together', async () => {
    const { later, item } = await setup();
    const e = await rejection(
      later.update({
        id: item.id,
        version: 1,
        name: 'a'.repeat(151),
        category: 'TOYS' as never,
        unit: 'PIECE',
      }),
    );
    expect(fieldsOf(e)).toEqual({
      name: ['Enter a name of 1–150 characters.'],
      category: ['Choose a category.'],
      unit: [UNIT_FIXED],
    });
  });

  it('leaves the stock untouched', async () => {
    const { later, item } = await setup();
    const updated = await later.update({ id: item.id, version: 1, name: 'Dry food' });
    expect(updated.physicalQuantity).toBe(500);
    expect(updated.createdAt).toBe(NOW.toISOString());
  });
});

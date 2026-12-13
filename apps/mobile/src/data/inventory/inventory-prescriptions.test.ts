import { describe, expect, it } from 'vitest';
import type { CreatePrescriptionInput } from '../types';
import { addBatch, archivePet, setupInventory } from './inventory-test-setup';

// IN-03-RX: the item detail lists the prescriptions linked to it that `use` accepts, so the use
// sheet can offer them. NOW is 2026-12-11 in Manila.

async function setup() {
  const data = await setupInventory();
  const item = await data.inventory.create({
    name: 'Pills',
    category: 'MEDICATION',
    unit: 'TABLET',
  });
  const rx = (over: Partial<CreatePrescriptionInput>) =>
    data.prescriptions.create({
      petId: data.rex.id,
      medicationName: 'Zyrtec',
      doseInstructions: 'As the vet said',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
      inventoryItemId: item.id,
      ...over,
    });
  return { ...data, item, rx };
}

describe('inventory.get: linked prescriptions (IN-03-RX)', () => {
  it('lists only prescriptions use accepts', async () => {
    const t = await setup();
    const zyrtec = await t.rx({});
    const apoquel = await t.rx({ petId: t.mochi.id, medicationName: 'apoquel' });
    await t.prescriptions.stop({ id: apoquel.id, version: 1 });
    const voided = await t.rx({ medicationName: 'Voided' });
    await t.prescriptions.void({ id: voided.id, version: 1, reason: 'Entered twice' });
    const bella = await t.pets.create({ name: 'Bella', species: 'DOG' });
    await t.rx({ petId: bella.id, medicationName: 'Archived pet' });
    await archivePet(t.db, bella.id);
    const elsewhere = await t.inventory.create({
      name: 'Other',
      category: 'SUPPLY',
      unit: 'PIECE',
    });
    await t.rx({ medicationName: 'Other', inventoryItemId: elsewhere.id });

    expect((await t.inventory.get(t.item.id)).prescriptions).toEqual([
      { id: apoquel.id, petId: t.mochi.id, petName: 'Mochi', medicationName: 'apoquel' },
      { id: zyrtec.id, petId: t.rex.id, petName: 'Rex', medicationName: 'Zyrtec' },
    ]);
  });

  it('an item with no links lists none', async () => {
    const t = await setup();
    expect((await t.inventory.get(t.item.id)).prescriptions).toEqual([]);
  });

  it('writes return the list too', async () => {
    const t = await setup();
    await t.rx({});
    const restocked = await t.inventory.restock({ itemId: t.item.id, quantity: '5' });
    expect(restocked.prescriptions).toHaveLength(1);
  });

  it('a use records a prescription linked through the contract', async () => {
    const t = await setup();
    // The supply is Mochi's only; Rex's prescription may still be given from it.
    const shared = await t.inventory.create({
      name: 'Shared pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      petIds: [t.mochi.id],
    });
    await addBatch(t.db, t.ownerId, shared.id, {
      quantityMilli: 10_000,
      createdAt: '2026-12-10T02:00:00.000Z',
    });
    const rx = await t.rx({ inventoryItemId: shared.id });
    const used = await t.inventory.use({ itemId: shared.id, quantity: '1', prescriptionId: rx.id });
    expect(used.usableQuantity).toBe(9);
    const page = await t.inventory.activity({ itemId: shared.id });
    expect(page.data[0]).toMatchObject({ type: 'USE', prescriptionId: rx.id, petId: null });
  });
});

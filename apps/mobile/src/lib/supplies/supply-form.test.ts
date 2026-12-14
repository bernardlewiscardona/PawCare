import { describe, expect, it } from 'vitest';
import { openReadyTestData } from '../../data/testing/test-data';
import { toScreenError } from './screen-error';
import {
  EMPTY_SUPPLY_FORM,
  buildCreateInput,
  buildUpdateInput,
  formFromItem,
  type SupplyFormState,
} from './supply-form';

const NOW = new Date('2026-12-11T02:00:00Z');

const kibble: SupplyFormState = {
  ...EMPTY_SUPPLY_FORM,
  name: '  Kibble ',
  category: 'FOOD',
  unit: 'GRAM',
  lowStockThreshold: '500',
  expiryLeadDays: 30,
};

const built = <T>(result: { ok: true; input: T } | { ok: false; fields: unknown }): T => {
  if (!result.ok) throw new Error('expected a request');
  return result.input;
};

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return toScreenError(e);
  }
  throw new Error('expected a rejection');
};

describe('supply form', () => {
  it('starts empty, warning 7 days before expiry', () => {
    expect(EMPTY_SUPPLY_FORM).toEqual({
      name: '',
      category: null,
      unit: null,
      petIds: [],
      lowStockThreshold: '',
      expiryLeadDays: 7,
    });
  });

  it('refuses missing picks before calling the data layer', () => {
    expect(buildCreateInput({ ...EMPTY_SUPPLY_FORM, name: 'Kibble' })).toEqual({
      ok: false,
      fields: { category: 'Choose a category.', unit: 'Choose how you count it.' },
    });
    expect(buildCreateInput({ ...kibble, unit: null })).toEqual({
      ok: false,
      fields: { unit: 'Choose how you count it.' },
    });
  });

  it('leaves a blank threshold out of a create', () => {
    expect(built(buildCreateInput({ ...kibble, lowStockThreshold: '  ' }))).toEqual({
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      petIds: [],
      expiryLeadDays: 30,
    });
  });

  it('creates, edits and clears the threshold through the repository', async () => {
    const data = await openReadyTestData({ now: NOW });
    const item = await data.inventory.create(built(buildCreateInput(kibble)));
    expect(item).toMatchObject({
      name: 'Kibble',
      lowStockThreshold: 500,
      expiryLeadDays: 30,
    });

    const form = formFromItem(item);
    expect(form).toEqual({
      name: 'Kibble',
      category: 'FOOD',
      unit: 'GRAM',
      petIds: [],
      lowStockThreshold: '500',
      expiryLeadDays: 30,
    });
    const updated = await data.inventory.update(
      built(buildUpdateInput({ ...form, name: 'Puppy kibble', lowStockThreshold: '' }, item)),
    );
    expect(updated).toMatchObject({ name: 'Puppy kibble', lowStockThreshold: null, version: 2 });
  });

  it('links and unlinks pets', async () => {
    const data = await openReadyTestData({ now: NOW });
    const rex = await data.pets.create({ name: 'Rex', species: 'DOG' });
    const item = await data.inventory.create(
      built(buildCreateInput({ ...kibble, petIds: [rex.id] })),
    );
    expect(formFromItem(item).petIds).toEqual([rex.id]);
    const updated = await data.inventory.update(
      built(buildUpdateInput({ ...formFromItem(item), petIds: [] }, item)),
    );
    expect(updated.pets).toEqual([]);
  });

  it('shows the data layer field error under the threshold', async () => {
    const data = await openReadyTestData({ now: NOW });
    const error = await failure(
      data.inventory.create(
        built(buildCreateInput({ ...kibble, unit: 'TABLET', lowStockThreshold: '1.5' })),
      ),
    );
    expect(error).toMatchObject({ kind: 'fields' });
    expect(error.kind === 'fields' && typeof error.fields.lowStockThreshold).toBe('string');
  });

  it('gives a stale conflict with the current item', async () => {
    const data = await openReadyTestData({ now: NOW });
    const item = await data.inventory.create(built(buildCreateInput(kibble)));
    await data.inventory.update(
      built(buildUpdateInput({ ...formFromItem(item), name: 'A' }, item)),
    );
    const error = await failure(
      data.inventory.update(built(buildUpdateInput({ ...formFromItem(item), name: 'B' }, item))),
    );
    expect(error).toMatchObject({ kind: 'conflict', current: { version: 2, name: 'A' } });
  });

  it('gives not-found when the supply was archived while editing', async () => {
    const data = await openReadyTestData({ now: NOW });
    const item = await data.inventory.create(built(buildCreateInput(kibble)));
    const archived = await data.inventory.archive({ id: item.id, version: item.version });
    const error = await failure(
      data.inventory.update(
        built(buildUpdateInput({ ...formFromItem(item), name: 'B' }, archived)),
      ),
    );
    expect(error).toEqual({ kind: 'not-found' });
  });
});

import { describe, expect, it } from 'vitest';
import { DataError } from '../errors';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { createPrescriptionRepository } from './prescription-repository';

async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DataError);
    return e as DataError;
  }
  throw new Error('expected rejection');
}

const fieldsOf = (e: DataError) => (e.details as { fields: Record<string, string[]> }).fields;
const CURSOR = ['Use the nextCursor from the previous page.'];

async function setup() {
  const data = await openReadyTestData();
  const mochi = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const rex = await data.pets.create({ name: 'Rex', species: 'DOG' });
  let n = 0;
  const add = (petId: string, startsOn: string, dailyTimes: string[] = ['08:00']) =>
    data.prescriptions.create({
      petId,
      medicationName: `Medicine ${n++}`,
      doseInstructions: 'As directed',
      startsOn,
      scheduleMode: 'FIXED_DAILY',
      dailyTimes,
    });
  return { ...data, mochi, rex, add };
}

describe('prescription repository: listForPet', () => {
  it('lists the latest start first with the ID as tiebreak', async () => {
    const { prescriptions, mochi, add } = await setup();
    const jan = await add(mochi.id, '2026-01-05');
    const mar1 = await add(mochi.id, '2026-03-01');
    const mar2 = await add(mochi.id, '2026-03-01');
    const dec = await add(mochi.id, '2025-12-31');
    const page = await prescriptions.listForPet(mochi.id);
    expect(page.data.map((p) => p.id)).toEqual([mar2.id, mar1.id, jan.id, dec.id]);
    expect(page.data[0]).toEqual(mar2);
    expect(page.nextCursor).toBeNull();
  });

  it('pages with a cursor', async () => {
    const { prescriptions, mochi, add } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      ids.push((await add(mochi.id, `2026-0${(i % 9) + 1}-${day}`)).id);
    }
    const first = await prescriptions.listForPet(mochi.id);
    expect(first.data).toHaveLength(20);
    expect(first.nextCursor).toBe(first.data[19]!.id);
    const second = await prescriptions.listForPet(mochi.id, { cursor: first.nextCursor! });
    expect(second.data).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    const all = [...first.data, ...second.data];
    expect(new Set(all.map((p) => p.id))).toEqual(new Set(ids));
    const keys = all.map((p) => `${p.startsOn}|${p.id}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it('counts prescriptions, not times, and returns every time', async () => {
    const { prescriptions, mochi, add } = await setup();
    for (const startsOn of ['2026-01-01', '2026-02-01', '2026-03-01']) {
      await add(mochi.id, startsOn, ['20:00', '08:00', '14:00']);
    }
    const page = await prescriptions.listForPet(mochi.id, { limit: 2 });
    expect(page.data).toHaveLength(2);
    for (const p of page.data) expect(p.dailyTimes).toEqual(['08:00', '14:00', '20:00']);
    expect(page.nextCursor).toBe(page.data[1]!.id);
    const rest = await prescriptions.listForPet(mochi.id, { limit: 2, cursor: page.nextCursor! });
    expect(rest.data.map((p) => p.startsOn)).toEqual(['2026-01-01']);
    expect(rest.data[0]!.dailyTimes).toEqual(['08:00', '14:00', '20:00']);
  });

  it("shows only this pet's prescriptions, and still an archived pet's", async () => {
    const { prescriptions, mochi, rex, add, db } = await setup();
    const own = await add(mochi.id, '2026-01-01');
    await add(rex.id, '2026-01-02');
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T09:00:00.000Z', mochi.id]),
    );
    expect((await prescriptions.listForPet(mochi.id)).data.map((p) => p.id)).toEqual([own.id]);
  });

  it('leaves out a voided prescription', async () => {
    const { prescriptions, mochi, add, db } = await setup();
    const kept = await add(mochi.id, '2026-01-01');
    const voided = await add(mochi.id, '2026-02-01');
    await db.write(['care_records'], (c) =>
      c.run(
        `UPDATE care_records SET status = 'VOIDED', void_reason = 'Entered twice', voided_at = ?
         WHERE id = ?`,
        ['2026-11-24T09:00:00.000Z', voided.id],
      ),
    );
    expect((await prescriptions.listForPet(mochi.id)).data.map((p) => p.id)).toEqual([kept.id]);
  });

  it("refuses another owner's pet and unknown pets", async () => {
    const { prescriptions, db } = await setup();
    const other = await addOtherOwnerPet(db);
    for (const petId of [other.petId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      const e = await rejection(prescriptions.listForPet(petId));
      expect([e.code, e.message, e.details]).toEqual(['NOT_FOUND', 'Not found', null]);
    }
  });

  it('rejects a bad limit and cursors that are not this list', async () => {
    const { prescriptions, vaccines, mochi, rex, add, db, deps } = await setup();
    await add(mochi.id, '2026-01-01');
    const rexMedicine = await add(rex.id, '2026-01-01');
    const vaccine = await vaccines.create({
      petId: mochi.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-01-01',
    });
    const other = await addOtherOwnerPet(db);
    const theirs = await createPrescriptionRepository(db, deps, other.ownerId).create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: 'As directed',
      startsOn: '2026-01-01',
      scheduleMode: 'AS_NEEDED',
    });
    for (const cursor of [
      'nope',
      '01900000-0000-7000-8000-0000000000ff',
      vaccine.id,
      rexMedicine.id,
      theirs.id,
    ]) {
      expect(fieldsOf(await rejection(prescriptions.listForPet(mochi.id, { cursor })))).toEqual({
        cursor: CURSOR,
      });
    }
    for (const limit of [0, 101]) {
      expect(
        fieldsOf(await rejection(prescriptions.listForPet(mochi.id, { limit }))).limit,
      ).toEqual(['Choose a page size of 1–100.']);
    }
  });
});

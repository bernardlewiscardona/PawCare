import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../database';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED, REQUIRED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { CreatePrescriptionInput } from '../types';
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

async function withPet(now?: Date) {
  const data = await openReadyTestData({ now });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  return { ...data, pet };
}

const archive = (db: Database, petId: string) =>
  db.write(['pets'], (c) =>
    c.run('UPDATE pets SET archived_at = ? WHERE id = ?', ['2026-11-24T09:00:00.000Z', petId]),
  );

const counts = (db: Database) =>
  db.read((c) =>
    c.get<{ records: number; prescriptions: number; times: number; logs: number }>(
      `SELECT (SELECT count(*) FROM care_records) AS records,
              (SELECT count(*) FROM prescriptions) AS prescriptions,
              (SELECT count(*) FROM prescription_times) AS times,
              (SELECT count(*) FROM change_log WHERE entity_type = 'care_record') AS logs`,
    ),
  );

const daily = (petId: string, extra: Partial<CreatePrescriptionInput> = {}) => ({
  petId,
  medicationName: 'Apoquel 16 mg',
  doseInstructions: '1 tablet with food',
  startsOn: '2026-11-20',
  scheduleMode: 'FIXED_DAILY' as const,
  dailyTimes: ['08:00'],
  ...extra,
});

describe('prescription repository: create and get', () => {
  it('records a daily prescription with every field', async () => {
    const { prescriptions, pet, db } = await withPet();
    const p = await prescriptions.create({
      petId: pet.id,
      medicationName: ' Apoquel 16 mg ',
      doseInstructions: ' 1 tablet with food ',
      prescriberName: ' Dr Cruz ',
      startsOn: '2026-11-20',
      endsOn: '2026-12-20',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['20:00', '08:00'],
    });
    expect(p).toEqual({
      id: p.id,
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      prescriberName: 'Dr Cruz',
      startsOn: '2026-11-20',
      endsOn: '2026-12-20',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
      timeZone: 'Asia/Manila',
      followsOwnerZone: true,
      lifecycle: 'ACTIVE',
      status: 'ACTIVE',
      stoppedAt: null,
      inventoryItemId: null,
      provenance: 'OWNER_ENTERED',
      voidReason: null,
      voidedAt: null,
      version: 1,
      createdAt: '2026-11-24T08:00:00.000Z',
      updatedAt: '2026-11-24T08:00:00.000Z',
    });
    expect(await counts(db)).toEqual({ records: 1, prescriptions: 1, times: 2, logs: 1 });
    const stored = await db.read(async (c) => ({
      parent: await c.get('SELECT kind, occurrence_date FROM care_records'),
      times: await c.all('SELECT local_time FROM prescription_times ORDER BY local_time'),
    }));
    expect(stored).toEqual({
      parent: { kind: 'PRESCRIPTION', occurrence_date: '2026-11-20' },
      times: [{ local_time: '08:00:00' }, { local_time: '20:00:00' }],
    });
    expect(await prescriptions.get(p.id)).toEqual(p);
  });

  it('records only the required fields', async () => {
    const { prescriptions, pet } = await withPet();
    const p = await prescriptions.create(daily(pet.id));
    expect(p).toMatchObject({ prescriberName: null, endsOn: null, dailyTimes: ['08:00'] });
  });

  it('stores no times for As needed and Manual', async () => {
    const { prescriptions, pet, db } = await withPet();
    for (const scheduleMode of ['AS_NEEDED', 'MANUAL'] as const) {
      const p = await prescriptions.create(daily(pet.id, { scheduleMode, dailyTimes: undefined }));
      expect(p).toMatchObject({ scheduleMode, dailyTimes: [] });
    }
    expect((await counts(db))!.times).toBe(0);
  });

  it('refuses times on an As needed or Manual schedule', async () => {
    const { prescriptions, pet, db } = await withPet();
    const e = await rejection(prescriptions.create(daily(pet.id, { scheduleMode: 'MANUAL' })));
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e)).toEqual({ dailyTimes: ['Only a daily schedule has dose times.'] });
    expect((await counts(db))!.prescriptions).toBe(0);
  });

  it('works out Planned and Ended from the dates', async () => {
    const { prescriptions, pet } = await withPet();
    expect((await prescriptions.create(daily(pet.id, { startsOn: '2026-12-01' }))).lifecycle).toBe(
      'PLANNED',
    );
    expect(
      (await prescriptions.create(daily(pet.id, { startsOn: '2026-11-01', endsOn: '2026-11-23' })))
        .lifecycle,
    ).toBe('ENDED');
  });

  it("uses today in the prescription's zone", async () => {
    // 17:00 UTC on 24 Nov is already 25 Nov in Manila.
    const { prescriptions, pet } = await withPet(new Date('2026-11-24T17:00:00Z'));
    const p = await prescriptions.create(
      daily(pet.id, { startsOn: '2026-11-01', endsOn: '2026-11-24' }),
    );
    expect(p.lifecycle).toBe('ENDED');
  });

  it('returns every field error at once and writes nothing', async () => {
    const { prescriptions, pet, db } = await withPet();
    const e = await rejection(
      prescriptions.create(
        daily(pet.id, {
          medicationName: ' ',
          doseInstructions: '',
          endsOn: '2026-11-19',
          dailyTimes: ['08:00', '08:00'],
        }),
      ),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(fieldsOf(e)).toEqual({
      medicationName: ['Enter a medication name of 1–150 characters.'],
      doseInstructions: ['Enter the dose instructions from your vet (up to 2,000 characters).'],
      endsOn: ["The end date can't be before the start date."],
      dailyTimes: ['Each dose time can be used once.'],
    });
    expect(await counts(db)).toEqual({ records: 0, prescriptions: 0, times: 0, logs: 0 });
  });

  it('checks the shape first', async () => {
    const { prescriptions, pet } = await withPet();
    const missing = await rejection(prescriptions.create({} as CreatePrescriptionInput));
    expect(fieldsOf(missing)).toEqual({
      petId: [REQUIRED],
      medicationName: [REQUIRED],
      doseInstructions: [REQUIRED],
      startsOn: [REQUIRED],
      scheduleMode: [REQUIRED],
    });
    const extra = await rejection(
      prescriptions.create({ ...daily(pet.id), dose: 2 } as unknown as CreatePrescriptionInput),
    );
    expect(fieldsOf(extra)).toEqual({ dose: [NOT_ALLOWED] });
    const mode = await rejection(
      prescriptions.create(daily(pet.id, { scheduleMode: 'DAILY' as never })),
    );
    expect(fieldsOf(mode)).toEqual({ scheduleMode: [INVALID] });
  });

  it('refuses dailyTimes that is not a list of strings', async () => {
    const { prescriptions, pet, db } = await withPet();
    for (const dailyTimes of ['08:00', null, [8], ['08:00', undefined]]) {
      const e = await rejection(prescriptions.create(daily(pet.id, { dailyTimes } as never)));
      expect(e.code).toBe('VALIDATION_FAILED');
      expect(fieldsOf(e)).toEqual({ dailyTimes: [INVALID] });
    }
    expect((await counts(db))!.prescriptions).toBe(0);
  });

  it('asks before saving a start before the pet was born', async () => {
    const { prescriptions, pet } = await withPet();
    const e = await rejection(prescriptions.create(daily(pet.id, { startsOn: '2019-01-01' })));
    expect(e.code).toBe('CONFIRMATION_REQUIRED');
    expect((e.details as { warnings: Record<string, string[]> }).warnings).toEqual({
      startsOn: ["This date is before Mochi's birth date. Save anyway?"],
    });
    const p = await prescriptions.create(
      daily(pet.id, { startsOn: '2019-01-01', confirmBeforeBirth: true }),
    );
    expect(p.startsOn).toBe('2019-01-01');
  });

  it('reports field errors before the birth warning', async () => {
    const { prescriptions, pet } = await withPet();
    const e = await rejection(
      prescriptions.create(daily(pet.id, { startsOn: '2019-01-01', medicationName: '' })),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
  });

  it('refuses archived, unknown, malformed and other-owner pets the same way', async () => {
    const { prescriptions, pets, db } = await withPet();
    const archived = await pets.create({ name: 'Old', species: 'DOG' });
    await archive(db, archived.id);
    const other = await addOtherOwnerPet(db);
    for (const petId of [
      archived.id,
      '01900000-0000-7000-8000-0000000000ff',
      'nope',
      other.petId,
    ]) {
      // Invalid fields too: the pet check comes first.
      const e = await rejection(prescriptions.create(daily(petId, { medicationName: '' })));
      expect(e.code).toBe('NOT_FOUND');
    }
  });

  it('logs field names only', async () => {
    const { prescriptions, pet, db, ownerId } = await withPet();
    const p = await prescriptions.create(
      daily(pet.id, { prescriberName: 'Dr Cruz', endsOn: '2026-12-20' }),
    );
    const log = await db.read((c) =>
      c.get<Record<string, unknown>>("SELECT * FROM change_log WHERE entity_type = 'care_record'"),
    );
    expect(log).toMatchObject({
      owner_id: ownerId,
      entity_id: p.id,
      entity_version: 1,
      action: 'prescription.created',
    });
    expect(JSON.parse(log!.fields as string)).toEqual([
      'petId',
      'medicationName',
      'doseInstructions',
      'prescriberName',
      'startsOn',
      'endsOn',
      'scheduleMode',
      'dailyTimes',
    ]);
    const text = JSON.stringify(log);
    for (const secret of ['Apoquel', 'tablet', 'Cruz']) expect(text).not.toContain(secret);
  });

  it('logs no optional names when they are absent', async () => {
    const { prescriptions, pet, db } = await withPet();
    await prescriptions.create(daily(pet.id, { scheduleMode: 'AS_NEEDED', dailyTimes: [] }));
    const log = await db.read((c) =>
      c.get<{ fields: string }>("SELECT fields FROM change_log WHERE entity_type = 'care_record'"),
    );
    expect(JSON.parse(log!.fields)).toEqual([
      'petId',
      'medicationName',
      'doseInstructions',
      'startsOn',
      'scheduleMode',
    ]);
  });

  it('leaves nothing behind when the change log fails', async () => {
    const { prescriptions, pet, db, deps } = await withPet();
    const spy = vi
      .spyOn(deps, 'newId')
      .mockReturnValueOnce('01900000-0000-7000-8000-0000000000d1')
      .mockReturnValueOnce('01900000-0000-7000-8000-0000000000d2')
      .mockReturnValueOnce('01900000-0000-7000-8000-0000000000d3')
      .mockReturnValue('bad');
    await expect(
      prescriptions.create(daily(pet.id, { dailyTimes: ['08:00', '20:00'] })),
    ).rejects.toThrow();
    spy.mockRestore();
    expect(await counts(db)).toEqual({ records: 0, prescriptions: 0, times: 0, logs: 0 });
  });

  it('saves the same medication twice without a warning', async () => {
    const { prescriptions, pet } = await withPet();
    await prescriptions.create(daily(pet.id));
    await expect(prescriptions.create(daily(pet.id))).resolves.toMatchObject({
      medicationName: 'Apoquel 16 mg',
    });
  });

  it("gets a prescription of an archived pet, but never another owner's", async () => {
    const { prescriptions, pet, db, deps } = await withPet();
    const p = await prescriptions.create(daily(pet.id));
    await archive(db, pet.id);
    expect(await prescriptions.get(p.id)).toEqual(p);

    const other = await addOtherOwnerPet(db);
    const theirs = await createPrescriptionRepository(db, deps, other.ownerId).create(
      daily(other.petId),
    );
    for (const id of [theirs.id, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await rejection(prescriptions.get(id))).code).toBe('NOT_FOUND');
    }
  });
});

import { describe, expect, it } from 'vitest';
import { openReadyTestData } from '../testing/test-data';
import { createRemindersRepository } from './reminders-repository';
import type { DesiredOccurrence, SourceAdapter } from './source';

const START = new Date('2026-12-03T00:00:00Z');
const T = '2026-12-03T12:00:00.000Z';
const E = '2026-12-04T00:00:00.000Z'; // T + 12 h: the next dose
const DOSE_ID = '01900000-0000-7000-8000-0000000000d1';

const plusMinutes = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();

async function setup() {
  const data = await openReadyTestData({ now: START });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  // A real PRESCRIPTION care record; As needed, so no doses are ever generated for it.
  const rx = await data.prescriptions.create({
    petId: pet.id,
    medicationName: 'Apoquel 16 mg',
    doseInstructions: '1 tablet with food',
    startsOn: '2026-12-01',
    scheduleMode: 'AS_NEEDED',
  });
  const adapter = (over: Partial<DesiredOccurrence> = {}): SourceAdapter => ({
    kind: 'PRESCRIPTION',
    desired: async () => [
      {
        careRecordId: rx.id,
        kind: 'PRESCRIPTION',
        occurrenceKey: `dose:${DOSE_ID}`,
        plannedTrigger: T,
        lateTrigger: null,
        doseOccurrenceId: DOSE_ID,
        expiresAt: E,
        ...over,
      },
    ],
  });
  const at = (iso: string, adapters: readonly SourceAdapter[]) =>
    createRemindersRepository(
      data.db,
      { ...data.deps, now: () => new Date(iso) },
      data.ownerId,
      adapters,
    );
  const only = async () => {
    const rows = await data.db.read((c) =>
      c.all<{
        id: string;
        state: string;
        available_at: string | null;
        dose_occurrence_id: string | null;
      }>('SELECT id, state, available_at, dose_occurrence_id FROM reminder_occurrences'),
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };
  const handOff = async () => {
    const { id } = await only();
    await data.db.write(['notification_handoffs'], (c) =>
      c.run(
        'INSERT INTO notification_handoffs (occurrence_id, owner_id, handed_at) VALUES (?, ?, ?)',
        [id, data.ownerId, START.toISOString()],
      ),
    );
  };
  return { ...data, pet, rx, adapter, at, only, handOff };
}

describe('reconcile: dose fields and expiry', () => {
  it('stores the dose id on the occurrence', async () => {
    const { at, adapter, only } = await setup();
    await at(START.toISOString(), [adapter()]).reconcile();
    expect(await only()).toMatchObject({ state: 'PENDING', dose_occurrence_id: DOSE_ID });
  });

  it('shows a late, unexpired reminder as delayed', async () => {
    const { at, adapter, only } = await setup();
    await at(START.toISOString(), [adapter()]).reconcile();
    const now = plusMinutes(T, 120);
    await at(now, [adapter()]).reconcile();
    expect(await only()).toMatchObject({ state: 'AVAILABLE', available_at: now });
  });

  it('suppresses a reminder once it has expired', async () => {
    const { at, adapter, only } = await setup();
    await at(START.toISOString(), [adapter()]).reconcile();
    await at(plusMinutes(E, 1), [adapter()]).reconcile();
    expect(await only()).toMatchObject({ state: 'SUPPRESSED', available_at: null });
  });

  it('suppresses an expired reminder even when the OS was handed it', async () => {
    const { at, adapter, only, handOff } = await setup();
    await at(START.toISOString(), [adapter()]).reconcile();
    await handOff();
    await at(plusMinutes(E, 1), [adapter()]).reconcile();
    expect(await only()).toMatchObject({ state: 'SUPPRESSED' });
  });

  it('delivers a handed-off reminder on time while it has not expired', async () => {
    const { at, adapter, only, handOff } = await setup();
    await at(START.toISOString(), [adapter()]).reconcile();
    await handOff();
    await at(plusMinutes(T, 1), [adapter()]).reconcile();
    expect(await only()).toMatchObject({ state: 'AVAILABLE', available_at: T });
  });

  it('without an expiry, keeps the 24-hour rule', async () => {
    const late = await setup();
    await late.at(START.toISOString(), [late.adapter({ expiresAt: null })]).reconcile();
    await late.at(plusMinutes(T, 30 * 60), [late.adapter({ expiresAt: null })]).reconcile();
    expect(await late.only()).toMatchObject({ state: 'SUPPRESSED' });

    const soon = await setup();
    await soon.at(START.toISOString(), [soon.adapter({ expiresAt: null })]).reconcile();
    await soon.at(plusMinutes(T, 120), [soon.adapter({ expiresAt: null })]).reconcile();
    expect(await soon.only()).toMatchObject({ state: 'AVAILABLE' });
  });

  it('leaves a vaccine reminder alone: handed off and late is still on time', async () => {
    const { at, only, handOff, vaccines, pet } = await setup();
    const v = await vaccines.create({
      petId: pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
    });
    const vaccine: SourceAdapter = {
      kind: 'VACCINE',
      desired: async () => [
        {
          careRecordId: v.id,
          kind: 'VACCINE',
          occurrenceKey: 'vaccine-due:x:2026-12-10',
          plannedTrigger: T,
          lateTrigger: null,
        },
      ],
    };
    await at(START.toISOString(), [vaccine]).reconcile();
    await handOff();
    await at(plusMinutes(T, 120), [vaccine]).reconcile();
    expect(await only()).toMatchObject({ state: 'AVAILABLE', available_at: T });
  });
});

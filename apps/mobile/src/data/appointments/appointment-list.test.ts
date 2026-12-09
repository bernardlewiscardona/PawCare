import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { DataError } from '../errors';
import { CURSOR_MESSAGE } from '../paging';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { AppointmentListQuery } from '../types';
import { createAppointmentRepository } from './appointment-repository';
import { seedAppointment } from './appointment-test-setup';

const NOW = new Date('2026-12-09T12:00:00.000Z');
const at = (minutesFromNow: number) =>
  new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString();

async function rejection(p: Promise<unknown>): Promise<DataError> {
  const error = await p.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DataError);
  return error as DataError;
}

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const mochi = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const biscuit = await data.pets.create({ name: 'Biscuit', species: 'DOG' });
  const seed = (row: Parameters<typeof seedAppointment>[2]) =>
    seedAppointment(data.db, data.ownerId, row);
  /** The repository with its clock moved to `now`. */
  const at_ = (now: Date) =>
    createAppointmentRepository(data.db, { ...data.deps, now: () => now }, data.ownerId);
  const ids = async (query: AppointmentListQuery) =>
    (await data.appointments.list(query)).data.map((a) => a.id);
  return { ...data, mochi, biscuit, seed, repoAt: at_, ids };
}

describe('appointments: list views', () => {
  it('lists future Planned visits soonest first, with the pet name', async () => {
    const { appointments, mochi, biscuit, seed } = await setup();
    const later = await seed({ petId: mochi.id, startsAt: at(120) });
    const sooner = await seed({ petId: biscuit.id, startsAt: at(60) });
    await seed({ petId: mochi.id, startsAt: at(30), status: 'CANCELED' });
    await seed({ petId: mochi.id, startsAt: at(-30) });

    const page = await appointments.list({ view: 'UPCOMING' });
    expect(page.data.map((a) => [a.id, a.petId, a.petName])).toEqual([
      [sooner, biscuit.id, 'Biscuit'],
      [later, mochi.id, 'Mochi'],
    ]);
    expect(page.data[0]).toMatchObject({ status: 'PLANNED', timeZone: 'UTC', title: 'Checkup' });
    expect(page.nextCursor).toBeNull();
  });

  it('puts a visit starting now in Needs Update and one a millisecond later in Upcoming', async () => {
    const { mochi, seed, ids } = await setup();
    const startsNow = await seed({ petId: mochi.id, startsAt: NOW.toISOString() });
    const justAfter = await seed({ petId: mochi.id, startsAt: '2026-12-09T12:00:00.001Z' });
    const inProgress = await seed({ petId: mochi.id, startsAt: at(-10), durationMinutes: 60 });

    expect(await ids({ view: 'UPCOMING' })).toEqual([justAfter]);
    expect(await ids({ view: 'NEEDS_UPDATE' })).toEqual([startsNow, inProgress]);
  });

  it('lists started Planned visits newest first, never in History', async () => {
    const { mochi, biscuit, seed, ids } = await setup();
    const old = await seed({ petId: mochi.id, startsAt: at(-3 * 24 * 60) });
    const recent = await seed({ petId: biscuit.id, startsAt: at(-120) });
    await seed({ petId: mochi.id, startsAt: at(-60), status: 'MISSED' });

    expect(await ids({ view: 'NEEDS_UPDATE' })).toEqual([recent, old]);
    expect(await ids({ view: 'HISTORY' })).not.toContain(recent);
    expect(await ids({ view: 'HISTORY' })).not.toContain(old);
  });

  it('lists finished visits newest first and filters by status', async () => {
    const { mochi, seed, ids } = await setup();
    const completed = await seed({ petId: mochi.id, startsAt: at(-300), status: 'COMPLETED' });
    const canceled = await seed({ petId: mochi.id, startsAt: at(600), status: 'CANCELED' });
    const missed = await seed({ petId: mochi.id, startsAt: at(-100), status: 'MISSED' });
    await seed({ petId: mochi.id, startsAt: at(-200) });
    await seed({ petId: mochi.id, startsAt: at(200) });

    expect(await ids({ view: 'HISTORY' })).toEqual([canceled, missed, completed]);
    expect(await ids({ view: 'HISTORY', status: 'MISSED' })).toEqual([missed]);
  });

  it('breaks ties at the same start by ID', async () => {
    const { mochi, biscuit, seed, ids } = await setup();
    const a = await seed({ petId: mochi.id, startsAt: at(60) });
    const b = await seed({ petId: biscuit.id, startsAt: at(60) });
    const c = await seed({ petId: mochi.id, startsAt: at(-60), status: 'COMPLETED' });
    const d = await seed({ petId: biscuit.id, startsAt: at(-60), status: 'MISSED' });
    const asc = (...xs: string[]) => [...xs].sort();

    expect(await ids({ view: 'UPCOMING' })).toEqual(asc(a, b));
    expect(await ids({ view: 'HISTORY' })).toEqual(asc(c, d).reverse());
  });

  it('orders by instant, not by local date', async () => {
    const { mochi, seed, ids } = await setup();
    // 2026-12-16 02:00 local, then 2026-12-15 02:00 local an hour later.
    const kiritimati = await seed({
      petId: mochi.id,
      startsAt: '2026-12-15T12:00:00.000Z',
      timeZone: 'Pacific/Kiritimati',
    });
    const pagoPago = await seed({
      petId: mochi.id,
      startsAt: '2026-12-15T13:00:00.000Z',
      timeZone: 'Pacific/Pago_Pago',
    });
    const sameInstant = await seed({
      petId: mochi.id,
      startsAt: '2026-12-15T12:00:00.000Z',
      timeZone: 'Pacific/Pago_Pago',
    });

    expect(await ids({ view: 'UPCOMING' })).toEqual([
      ...[kiritimati, sameInstant].sort(),
      pagoPago,
    ]);
  });
});

describe('appointments: list filters', () => {
  it('filters History by the local start date, inclusive', async () => {
    const { mochi, seed, ids } = await setup();
    // 2026-12-01 08:30 in Tokyo.
    const tokyo = await seed({
      petId: mochi.id,
      startsAt: '2026-11-30T23:30:00.000Z',
      timeZone: 'Asia/Tokyo',
      status: 'COMPLETED',
    });
    const nov = await seed({
      petId: mochi.id,
      startsAt: '2026-11-20T09:00:00.000Z',
      status: 'MISSED',
    });
    const dec = await seed({
      petId: mochi.id,
      startsAt: '2026-12-05T09:00:00.000Z',
      status: 'MISSED',
    });

    expect(await ids({ view: 'HISTORY', from: '2026-12-01', to: '2026-12-01' })).toEqual([tokyo]);
    expect(await ids({ view: 'HISTORY', to: '2026-11-30' })).toEqual([nov]);
    expect(await ids({ view: 'HISTORY', from: '2026-12-01' })).toEqual([dec, tokyo]);
    expect(await ids({ view: 'HISTORY', to: '2026-12-01' })).toEqual([tokyo, nov]);
    expect(await ids({ view: 'HISTORY', from: '2026-12-05' })).toEqual([dec]);
  });

  it("lists one pet's visits, an archived pet's included", async () => {
    const { mochi, biscuit, seed, ids, db } = await setup();
    const mochiVisit = await seed({ petId: mochi.id, startsAt: at(60) });
    await seed({ petId: biscuit.id, startsAt: at(90) });
    const archivedVisit = await seed({ petId: biscuit.id, startsAt: at(-60), status: 'COMPLETED' });
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW.toISOString(), biscuit.id]),
    );

    expect(await ids({ view: 'UPCOMING', petId: mochi.id })).toEqual([mochiVisit]);
    expect(await ids({ view: 'HISTORY', petId: biscuit.id })).toEqual([archivedVisit]);
    expect(await ids({ view: 'HISTORY' })).toEqual([archivedVisit]);
  });

  it('keeps same-name pets and same-name providers apart', async () => {
    const { pets, mochi, seed, appointments } = await setup();
    const twin = await pets.create({ name: 'Mochi', species: 'DOG' });
    await seed({ petId: mochi.id, startsAt: at(60), location: 'Springfield' });
    await seed({ petId: twin.id, startsAt: at(90), location: 'Shelbyville' });

    const page = await appointments.list({ view: 'UPCOMING' });
    expect(page.data.map((a) => [a.petId, a.petName, a.providerName, a.location])).toEqual([
      [mochi.id, 'Mochi', 'Harbor Vet', 'Springfield'],
      [twin.id, 'Mochi', 'Harbor Vet', 'Shelbyville'],
    ]);
  });

  it("doesn't find another owner's, an unknown or a malformed pet", async () => {
    const { appointments, db } = await setup();
    const other = await addOtherOwnerPet(db);
    for (const petId of [other.petId, '01900000-0000-7000-8000-0000000000ff', 'abc']) {
      const error = await rejection(appointments.list({ view: 'UPCOMING', petId }));
      expect(error.code).toBe(ErrorCode.NOT_FOUND);
    }
  });

  it("never shows another owner's visits", async () => {
    const { db, ids } = await setup();
    const other = await addOtherOwnerPet(db);
    await seedAppointment(db, other.ownerId, { petId: other.petId, startsAt: at(60) });
    await seedAppointment(db, other.ownerId, { petId: other.petId, startsAt: at(-60) });
    await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: at(-60),
      status: 'MISSED',
    });

    for (const view of ['UPCOMING', 'NEEDS_UPDATE', 'HISTORY'] as const) {
      expect(await ids({ view })).toEqual([]);
    }
  });
});

describe('appointments: list paging', () => {
  it('pages 20 at a time by default', async () => {
    const { appointments, mochi, seed } = await setup();
    const all: string[] = [];
    for (let i = 1; i <= 25; i++) all.push(await seed({ petId: mochi.id, startsAt: at(i * 60) }));

    const first = await appointments.list({ view: 'UPCOMING' });
    expect(first.data.map((a) => a.id)).toEqual(all.slice(0, 20));
    expect(first.nextCursor).toBe(all[19]);
    const second = await appointments.list({ view: 'UPCOMING', cursor: first.nextCursor! });
    expect(second.data.map((a) => a.id)).toEqual(all.slice(20));
    expect(second.nextCursor).toBeNull();
  });

  it('walks every view once with small pages, ties included', async () => {
    const { appointments, mochi, biscuit, seed } = await setup();
    const minutes = [60, 60, 120, 180, 180, -60, -60, -120, -180];
    for (const [i, m] of minutes.entries()) {
      const petId = i % 2 === 0 ? mochi.id : biscuit.id;
      await seed({ petId, startsAt: at(m) });
      await seed({ petId, startsAt: at(m), status: i % 3 === 0 ? 'CANCELED' : 'COMPLETED' });
    }

    for (const view of ['UPCOMING', 'NEEDS_UPDATE', 'HISTORY'] as const) {
      const whole = (await appointments.list({ view, limit: 100 })).data.map((a) => a.id);
      const walked: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await appointments.list({ view, limit: 2, cursor });
        walked.push(...page.data.map((a) => a.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(walked).toEqual(whole);
      expect(new Set(walked).size).toBe(walked.length);
    }
  });

  it('refuses a cursor that names no visit of this owner', async () => {
    const { appointments, medical, mochi, db } = await setup();
    const other = await addOtherOwnerPet(db);
    const otherVisit = await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: at(60),
    });
    const record = await medical.create({
      petId: mochi.id,
      eventType: 'VISIT',
      title: 'Limp',
      occurrenceDate: '2026-12-01',
    });
    for (const cursor of [otherVisit, record.id, '01900000-0000-7000-8000-0000000000ff']) {
      const error = await rejection(appointments.list({ view: 'UPCOMING', cursor }));
      expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(error.details).toMatchObject({ fields: { cursor: [CURSOR_MESSAGE] } });
    }
  });

  it("refuses another pet's visit as the cursor under a pet filter", async () => {
    const { appointments, mochi, biscuit, seed } = await setup();
    await seed({ petId: mochi.id, startsAt: at(60) });
    const biscuitVisit = await seed({ petId: biscuit.id, startsAt: at(90) });

    const error = await rejection(
      appointments.list({ view: 'UPCOMING', petId: mochi.id, cursor: biscuitVisit }),
    );
    expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(error.details).toMatchObject({ fields: { cursor: [CURSOR_MESSAGE] } });
  });

  it('carries on from a cursor whose visit has since started', async () => {
    const { appointments, mochi, seed, repoAt } = await setup();
    const visits: string[] = [];
    for (const m of [60, 120, 180, 240])
      visits.push(await seed({ petId: mochi.id, startsAt: at(m) }));

    const first = await appointments.list({ view: 'UPCOMING', limit: 2 });
    expect(first.data.map((a) => a.id)).toEqual(visits.slice(0, 2));

    // 2.5 hours later the cursor's visit is in Needs Update.
    const later = repoAt(new Date(at(150)));
    const second = await later.list({ view: 'UPCOMING', limit: 2, cursor: first.nextCursor! });
    expect(second.data.map((a) => a.id)).toEqual(visits.slice(2));
    expect(second.nextCursor).toBeNull();
  });
});

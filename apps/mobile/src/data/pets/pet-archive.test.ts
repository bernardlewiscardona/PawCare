import { describe, expect, it } from 'vitest';
import { addOtherOwnerPet } from '../testing/test-data';
import type { Pet } from '../types';
import { BLOCKED, FIRST, LATER, NOW, STALE, failure, setup } from './archive-fixture';

const ids = (page: { data: Pet[] }) => page.data.map((p) => p.id);

describe('pets.archive', () => {
  it('archives a pet with no Planned visits and keeps its history readable', async () => {
    const { pet, petsAt, medical, vaccines, timeline, changeLog } = await setup();
    await medical.create({
      petId: pet.id,
      eventType: 'GENERAL_NOTE',
      title: 'Itchy ears',
      occurrenceDate: '2026-12-01',
    });
    await vaccines.create({ petId: pet.id, vaccineName: 'Rabies', administeredOn: '2026-11-20' });

    const archived = await petsAt().archive({ id: pet.id, version: pet.version });

    expect(archived).toMatchObject({ id: pet.id, archivedAt: NOW, version: pet.version + 1 });
    expect(ids(await petsAt().list())).not.toContain(pet.id);
    expect(ids(await petsAt().list({ archived: true }))).toEqual([pet.id]);
    expect(await petsAt().selected()).toBeNull();
    expect((await timeline.list({ petId: pet.id })).data).toHaveLength(2);
    expect(await petsAt().get(pet.id)).toEqual(archived);
    expect((await changeLog()).at(-1)).toEqual({
      action: 'pet.archived',
      entity_id: pet.id,
      entity_version: pet.version + 1,
      fields: '["archivedAt"]',
    });
  });

  it('is blocked by an upcoming Planned visit and writes nothing', async () => {
    const { pet, petsAt, visit, changeLog } = await setup();
    const v = await visit();
    const logged = await changeLog();

    const e = await failure(petsAt().archive({ id: pet.id, version: pet.version }));

    expect(e.code).toBe('ARCHIVE_BLOCKED');
    expect(e.message).toBe(BLOCKED);
    expect(e.details).toEqual({
      appointments: [
        {
          id: v.id,
          title: 'Check-up',
          localStartDate: '2026-12-20',
          localStartTime: '09:00',
          timeZone: 'Asia/Manila',
          needsUpdate: false,
        },
      ],
    });
    expect(await petsAt().get(pet.id)).toEqual(pet);
    expect(await changeLog()).toEqual(logged);
  });

  it('is blocked by a past Planned visit (Needs Update, D-ERD-2)', async () => {
    const { pet, petsAt, visit } = await setup();
    await visit({ startDate: '2026-12-04' });

    const e = await failure(petsAt().archive({ id: pet.id, version: pet.version }));

    expect(e.code).toBe('ARCHIVE_BLOCKED');
    expect(e.details).toMatchObject({
      appointments: [{ localStartDate: '2026-12-04', needsUpdate: true }],
    });
  });

  it('lists several blocking visits by start, then id', async () => {
    const { pet, petsAt, visit } = await setup();
    const late = await visit();
    const past = await visit({ startDate: '2026-12-04', title: 'Dental' });
    const twin = await visit({ title: 'Vaccines', confirmOverlap: true });

    const e = await failure(petsAt().archive({ id: pet.id, version: pet.version }));

    const listed = (e.details as { appointments: { id: string }[] }).appointments;
    expect(listed.map((a) => a.id)).toEqual([past.id, ...[late.id, twin.id].sort()]);
  });

  it('lists a visit entered in another zone in that zone', async () => {
    const { pet, petsAt, visit } = await setup();
    await visit({ timeZone: 'Asia/Tokyo', startTime: '09:00' });

    const e = await failure(petsAt().archive({ id: pet.id, version: pet.version }));

    expect(e.details).toMatchObject({
      appointments: [
        { localStartDate: '2026-12-20', localStartTime: '09:00', timeZone: 'Asia/Tokyo' },
      ],
    });
  });

  it('is not blocked by Completed, Missed or Canceled visits', async () => {
    const { pet, petsAt, visit, appointmentsAt } = await setup();
    const done = await visit({ startDate: '2026-12-04' });
    const missed = await visit({ startDate: '2026-12-04', startTime: '11:00' });
    const canceled = await visit();
    await appointmentsAt(NOW).recordOutcome({
      id: done.id,
      version: done.version,
      outcome: 'COMPLETED',
    });
    await appointmentsAt(NOW).recordOutcome({
      id: missed.id,
      version: missed.version,
      outcome: 'MISSED',
    });
    await appointmentsAt(NOW).cancel({ id: canceled.id, version: canceled.version });

    const archived = await petsAt().archive({ id: pet.id, version: pet.version });

    expect(archived.archivedAt).toBe(NOW);
  });

  it("is not blocked by another pet's Planned visit", async () => {
    const { pet, pets, petsAt, visit } = await setup();
    const rex = await pets.create({ name: 'Rex', species: 'DOG' });
    await visit({ petId: rex.id });

    const archived = await petsAt().archive({ id: pet.id, version: pet.version });

    expect(archived.archivedAt).toBe(NOW);
  });

  it('returns an already archived pet unchanged, whatever the version', async () => {
    const { pet, petsAt, changeLog } = await setup();
    const archived = await petsAt().archive({ id: pet.id, version: pet.version });
    const logged = await changeLog();

    expect(await petsAt(LATER).archive({ id: pet.id, version: pet.version })).toEqual(archived);
    expect(await petsAt(LATER).archive({ id: pet.id, version: 99 })).toEqual(archived);
    expect(await changeLog()).toEqual(logged);
  });

  it('refuses a stale version with the current pet', async () => {
    const { pet, petsAt } = await setup();
    const renamed = await petsAt().update({ id: pet.id, version: pet.version, name: 'Mochi II' });

    const e = await failure(petsAt().archive({ id: pet.id, version: pet.version }));

    expect(e.code).toBe('CONFLICT');
    expect(e.message).toBe(STALE);
    expect(e.details).toEqual({ current: renamed });
    expect((await petsAt().get(pet.id)).archivedAt).toBeNull();
  });

  it("is NOT_FOUND for unknown, malformed and another owner's pets, writing nothing", async () => {
    const { db, petsAt, changeLog } = await setup();
    const other = await addOtherOwnerPet(db);
    const logged = await changeLog();

    for (const id of [other.petId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await failure(petsAt().archive({ id, version: 1 }))).code).toBe('NOT_FOUND');
    }
    const row = await db.read((c) =>
      c.get<{ archived_at: string | null }>('SELECT archived_at FROM pets WHERE id = ?', [
        other.petId,
      ]),
    );
    expect(row).toEqual({ archived_at: null });
    expect(await changeLog()).toEqual(logged);
  });

  it('is VALIDATION_FAILED for a missing version', async () => {
    const { pet, petsAt } = await setup();

    const e = await failure(petsAt().archive({ id: pet.id } as never));

    expect(e.code).toBe('VALIDATION_FAILED');
    expect(e.details).toMatchObject({ fields: { version: expect.any(Array) } });
  });

  it('makes a later visit create for the pet NOT_FOUND', async () => {
    const { pet, petsAt, visit } = await setup();
    await petsAt().archive({ id: pet.id, version: pet.version });

    const e = await failure(visit());

    expect(e.code).toBe('NOT_FOUND');
  });
});

describe('pets.restore', () => {
  it('restores an archived pet to the active list', async () => {
    const { pet, petsAt, changeLog } = await setup();
    const archived = await petsAt().archive({ id: pet.id, version: pet.version });

    const restored = await petsAt(LATER).restore({ id: pet.id, version: archived.version });

    expect(restored).toMatchObject({ archivedAt: null, version: archived.version + 1 });
    expect(ids(await petsAt(LATER).list())).toEqual([pet.id]);
    expect(ids(await petsAt(LATER).list({ archived: true }))).toEqual([]);
    expect((await changeLog()).at(-1)).toEqual({
      action: 'pet.restored',
      entity_id: pet.id,
      entity_version: archived.version + 1,
      fields: '["archivedAt"]',
    });
  });

  it('returns an active pet unchanged, whatever the version', async () => {
    const { pet, petsAt, changeLog } = await setup();
    const logged = await changeLog();

    expect(await petsAt().restore({ id: pet.id, version: 99 })).toEqual(pet);
    expect(await changeLog()).toEqual(logged);
  });

  it('refuses a stale version with the current pet', async () => {
    const { pet, petsAt } = await setup();
    const archived = await petsAt().archive({ id: pet.id, version: pet.version });

    const e = await failure(petsAt().restore({ id: pet.id, version: pet.version }));

    expect(e.code).toBe('CONFLICT');
    expect(e.message).toBe(STALE);
    expect(e.details).toEqual({ current: archived });
  });

  it("is NOT_FOUND for unknown, malformed and another owner's pets, writing nothing", async () => {
    const { db, petsAt, changeLog } = await setup();
    const other = await addOtherOwnerPet(db);
    await db.write(['pets'], (c) =>
      c.run('UPDATE pets SET archived_at = ? WHERE id = ?', [FIRST, other.petId]),
    );
    const logged = await changeLog();

    for (const id of [other.petId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await failure(petsAt().restore({ id, version: 1 }))).code).toBe('NOT_FOUND');
    }
    const row = await db.read((c) =>
      c.get<{ archived_at: string | null }>('SELECT archived_at FROM pets WHERE id = ?', [
        other.petId,
      ]),
    );
    expect(row).toEqual({ archived_at: FIRST });
    expect(await changeLog()).toEqual(logged);
  });

  it('selects a restored pet again only if it was the stored selection', async () => {
    const { pet, pets, petsAt } = await setup();
    const rex = await pets.create({ name: 'Rex', species: 'DOG' });
    await pets.select(pet.id);
    const archived = await petsAt().archive({ id: pet.id, version: pet.version });
    expect((await petsAt().selected())?.id).toBe(rex.id);
    const restored = await petsAt().restore({ id: pet.id, version: archived.version });
    expect((await petsAt().selected())?.id).toBe(pet.id);

    await pets.select(rex.id);
    const again = await petsAt().archive({ id: pet.id, version: restored.version });
    await petsAt().restore({ id: pet.id, version: again.version });
    expect((await petsAt().selected())?.id).toBe(rex.id);
  });
});

describe('pets.list({ archived })', () => {
  it('pages archived pets by id like the active list', async () => {
    const { pet, pets, petsAt } = await setup();
    const rex = await pets.create({ name: 'Rex', species: 'DOG' });
    await petsAt().archive({ id: pet.id, version: pet.version });
    await petsAt().archive({ id: rex.id, version: rex.version });

    const first = await petsAt().list({ archived: true, limit: 1 });
    expect(ids(first)).toEqual([pet.id]);
    const second = await petsAt().list({ archived: true, limit: 1, cursor: first.nextCursor! });
    expect(ids(second)).toEqual([rex.id]);
    expect(second.nextCursor).toBeNull();
  });

  it('refuses a non-boolean archived', async () => {
    const { petsAt } = await setup();

    const e = await failure(petsAt().list({ archived: 'yes' as never }));

    expect(e.code).toBe('VALIDATION_FAILED');
    expect(e.details).toMatchObject({ fields: { archived: expect.any(Array) } });
  });
});

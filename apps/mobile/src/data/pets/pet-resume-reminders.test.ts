import { describe, expect, it } from 'vitest';
import { createCareDueRepository } from '../care-due/care-due-repository';
import { addOtherOwnerPet } from '../testing/test-data';
import {
  FIRST,
  LATER,
  NOW,
  failure,
  occurrencesOf,
  schedulesOf,
  setup,
  withSources,
} from './archive-fixture';

type Setup = Pick<Awaited<ReturnType<typeof setup>>, 'pet' | 'petsAt' | 'remindersAt'>;

/** Archives the pet at NOW (with a pass), then restores it at `restoreAt`. */
async function archiveAndRestore(t: Setup, restoreAt = LATER) {
  const pet = await t.petsAt().get(t.pet.id);
  const archived = await t.petsAt().archive({ id: pet.id, version: pet.version });
  await t.remindersAt(NOW).reconcile();
  return t.petsAt(restoreAt).restore({ id: pet.id, version: archived.version });
}

async function sourcesRestored() {
  const t = await withSources();
  await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
  const restored = await archiveAndRestore(t);
  return { ...t, restored };
}

describe('pets.resumeReminders', () => {
  it('turns every flagged schedule back on as a new schedule version', async () => {
    const t = await sourcesRestored();

    const pet = await t.petsAt(LATER).resumeReminders(t.pet.id);

    expect(pet.remindersOff).toBe(false);
    const schedules = await schedulesOf(t.db, t.pet.id);
    expect(schedules).toHaveLength(4);
    for (const s of schedules) {
      expect(s).toMatchObject({ suppressed_by_archive: 0, schedule_version: 2 });
    }
  });

  it('declares pets in its write, so the reminder runner starts a pass', async () => {
    const t = await sourcesRestored();
    const seen: string[][] = [];
    t.db.subscribe((tables) => seen.push([...tables]));

    await t.petsAt(LATER).resumeReminders(t.pet.id);

    expect(seen.at(-1)).toEqual(expect.arrayContaining(['pets', 'reminder_schedules']));
  });

  it('gives a vaccine reminder that fell during the archive, late, while the due date is ahead', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-15',
    });
    await t.remindersAt(FIRST).reconcile();
    await archiveAndRestore(t);
    await t.remindersAt(LATER).reconcile();
    const [schedule] = await schedulesOf(t.db, t.pet.id);
    // The reminder of 09:00 on 8 Dec fell while the pet was archived.
    expect(await occurrencesOf(t.db, [schedule.id])).toMatchObject([
      { state: 'SUPPRESSED', trigger_at_utc: '2026-12-08T01:00:00.000Z' },
    ]);

    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.remindersAt(LATER).reconcile();

    const rows = await t.db.read((c) =>
      c.all<{ state: string; trigger_at_utc: string }>(
        `SELECT state, trigger_at_utc FROM reminder_occurrences
          WHERE schedule_id = ? AND schedule_version = 2`,
        [schedule.id],
      ),
    );
    // Late, at the next date-only delivery time: 09:00 on 11 Dec in Manila.
    expect(rows).toEqual([{ state: 'PENDING', trigger_at_utc: '2026-12-11T01:00:00.000Z' }]);
  });

  it('shows overdue care after a restore and sends no reminder for it', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-07',
    });
    await t.remindersAt(FIRST).reconcile();
    await archiveAndRestore(t);

    const careDue = createCareDueRepository(
      t.db,
      { ...t.deps, now: () => new Date(LATER) },
      t.ownerId,
    );
    expect((await careDue.list({ petId: t.pet.id })).data).toMatchObject([
      { kind: 'VACCINE_DUE', group: 'OVERDUE', petId: t.pet.id },
    ]);
    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.remindersAt(LATER).reconcile();

    const [schedule] = await schedulesOf(t.db, t.pet.id);
    const live = (await occurrencesOf(t.db, [schedule.id])).filter(
      (r) => r.state === 'PENDING' || r.state === 'AVAILABLE',
    );
    expect(live).toEqual([]);
  });

  it('does not bring back a vaccine reminder given up before the archive', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-15',
    });
    await t.remindersAt(FIRST).reconcile();
    // The phone was off: 26 hours after its 09:00 trigger on 8 Dec the pass gives the reminder up.
    const offline = '2026-12-09T03:00:00.000Z';
    await t.remindersAt(offline).reconcile();
    const [schedule] = await schedulesOf(t.db, t.pet.id);
    expect(await occurrencesOf(t.db, [schedule.id])).toMatchObject([{ state: 'SUPPRESSED' }]);
    const archiveAt = '2026-12-09T04:00:00.000Z';
    const pet = await t.petsAt(archiveAt).get(t.pet.id);
    const archived = await t.petsAt(archiveAt).archive({ id: pet.id, version: pet.version });
    await t.remindersAt(archiveAt).reconcile();
    await t.petsAt(LATER).restore({ id: pet.id, version: archived.version });

    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.remindersAt(LATER).reconcile();

    const rows = await occurrencesOf(t.db, [schedule.id]);
    expect(rows.filter((r) => r.state === 'PENDING' || r.state === 'AVAILABLE')).toEqual([]);
  });

  it('never repeats a reminder when no pass ran between the archive and the resume', async () => {
    for (const resumeAt of [NOW, LATER]) {
      const t = await withSources();
      await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
      const pet = await t.petsAt().get(t.pet.id);
      const archived = await t.petsAt().archive({ id: pet.id, version: pet.version });
      await t.petsAt(resumeAt).restore({ id: pet.id, version: archived.version });

      await t.petsAt(resumeAt).resumeReminders(t.pet.id);
      await t.remindersAt(resumeAt).reconcile();
      await t.remindersAt('2026-12-30T02:00:00.000Z').reconcile();

      const repeated = await t.db.read((c) =>
        c.all(
          `SELECT schedule_id, occurrence_key FROM reminder_occurrences
            WHERE state IN ('PENDING', 'AVAILABLE')
            GROUP BY schedule_id, occurrence_key HAVING count(*) > 1`,
        ),
      );
      expect(repeated).toEqual([]);
    }
  });

  it('creates only future dose and custom reminders on the next pass', async () => {
    const t = await sourcesRestored();

    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.remindersAt(LATER).reconcile();

    const schedules = await schedulesOf(t.db, t.pet.id);
    for (const kind of ['PRESCRIPTION', 'CUSTOM']) {
      const schedule = schedules.find((s) => s.kind === kind)!;
      const rows = await t.db.read((c) =>
        c.all<{ state: string; trigger_at_utc: string }>(
          `SELECT state, trigger_at_utc FROM reminder_occurrences
            WHERE schedule_id = ? AND schedule_version = 2`,
          [schedule.id],
        ),
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.trigger_at_utc > LATER && r.state === 'PENDING')).toBe(true);
    }
  });

  it('leaves a custom reminder the owner switched off, off', async () => {
    const t = await setup();
    const custom = await t.customReminders.create({
      petId: t.pet.id,
      title: 'Brush teeth',
      startDate: '2026-12-04',
      startTime: '09:00',
      recurrence: 'DAILY',
    });
    await t.remindersAt(FIRST).reconcile();
    await t.customReminders.setEnabled({ id: custom.id, version: custom.version, enabled: false });
    const restored = await archiveAndRestore(t);
    expect(restored.remindersOff).toBe(false);

    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.remindersAt(LATER).reconcile();

    const [schedule] = await schedulesOf(t.db, t.pet.id);
    const rows = await occurrencesOf(t.db, [schedule.id]);
    expect(rows.filter((r) => r.state === 'PENDING')).toEqual([]);
    expect((await t.customReminders.get(custom.id)).enabled).toBe(false);
  });

  it('logs pet.reminders_resumed once with the pet version', async () => {
    const t = await sourcesRestored();

    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.petsAt(LATER).resumeReminders(t.pet.id);

    const resumed = (await t.changeLog()).filter((e) => e.action === 'pet.reminders_resumed');
    expect(resumed).toEqual([
      {
        action: 'pet.reminders_resumed',
        entity_id: t.pet.id,
        entity_version: t.restored.version,
        fields: '["remindersOff"]',
      },
    ]);
  });

  it('is a no-op for a pet with nothing turned off', async () => {
    const t = await withSources();
    const logged = await t.changeLog();
    const before = await schedulesOf(t.db, t.pet.id);

    const pet = await t.petsAt().resumeReminders(t.pet.id);

    expect(pet).toEqual(await t.petsAt().get(t.pet.id));
    expect(await schedulesOf(t.db, t.pet.id)).toEqual(before);
    expect(await t.changeLog()).toEqual(logged);
  });

  it("is NOT_FOUND for an archived, unknown, malformed or another owner's pet, writing nothing", async () => {
    const t = await withSources();
    await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
    const pet = await t.petsAt().get(t.pet.id);
    await t.petsAt().archive({ id: pet.id, version: pet.version });
    const other = await addOtherOwnerPet(t.db);
    const before = await schedulesOf(t.db, t.pet.id);
    const logged = await t.changeLog();

    for (const id of [t.pet.id, other.petId, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      expect((await failure(t.petsAt().resumeReminders(id))).code).toBe('NOT_FOUND');
    }
    expect(await schedulesOf(t.db, t.pet.id)).toEqual(before);
    expect(await t.changeLog()).toEqual(logged);
  });

  it('survives archive, restore and resume twice', async () => {
    const t = await sourcesRestored();
    await t.petsAt(LATER).resumeReminders(t.pet.id);
    await t.remindersAt(LATER).reconcile();

    const again = '2026-12-12T02:00:00.000Z';
    const pet = await t.petsAt(again).get(t.pet.id);
    const archived = await t.petsAt(again).archive({ id: pet.id, version: pet.version });
    expect(archived.remindersOff).toBe(true);
    await t.remindersAt(again).reconcile();
    await t.petsAt(again).restore({ id: pet.id, version: archived.version });
    await t.petsAt(again).resumeReminders(t.pet.id);
    await t.remindersAt(again).reconcile();

    const schedules = await schedulesOf(t.db, t.pet.id);
    for (const s of schedules) {
      expect(s).toMatchObject({ suppressed_by_archive: 0, schedule_version: 3 });
    }
    const pending = (
      await occurrencesOf(
        t.db,
        schedules.map((s) => s.id),
      )
    ).filter((r) => r.state === 'PENDING');
    expect(pending.length).toBeGreaterThan(0);
  });
});

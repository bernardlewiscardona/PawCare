import { describe, expect, it } from 'vitest';
import type { Database } from '../database';
import { FIRST, LATER, NOW, setup } from './archive-fixture';

/** Every reminder schedule whose source belongs to the pet. */
const schedulesOf = (db: Database, petId: string) =>
  db.read((c) =>
    c.all<{
      id: string;
      kind: string;
      source_id: string;
      suppressed_by_archive: number;
      schedule_version: number;
    }>(
      `SELECT s.id, COALESCE(s.care_record_kind, 'CUSTOM') AS kind,
              COALESCE(s.care_record_id, s.custom_reminder_id) AS source_id,
              s.suppressed_by_archive, s.schedule_version
         FROM reminder_schedules s
         LEFT JOIN care_records r ON r.owner_id = s.owner_id AND r.id = s.care_record_id
         LEFT JOIN custom_reminders cr ON cr.owner_id = s.owner_id AND cr.id = s.custom_reminder_id
        WHERE COALESCE(r.pet_id, cr.pet_id) = ?
        ORDER BY kind, s.id`,
      [petId],
    ),
  );

/** Valid (not cancelled) doses of a prescription after `iso`. */
const validDosesAfter = (db: Database, prescriptionId: string, iso: string) =>
  db.read((c) =>
    c.all<{ scheduled_at_utc: string }>(
      `SELECT scheduled_at_utc FROM dose_occurrences
        WHERE prescription_id = ? AND invalidated_at IS NULL AND scheduled_at_utc > ?`,
      [prescriptionId, iso],
    ),
  );

const occurrencesOf = (db: Database, scheduleIds: string[]) =>
  db.read((c) =>
    c.all<{ schedule_id: string; state: string; trigger_at_utc: string }>(
      `SELECT schedule_id, state, trigger_at_utc FROM reminder_occurrences
        WHERE schedule_id IN (${scheduleIds.map(() => '?').join(', ') || 'NULL'})
        ORDER BY trigger_at_utc`,
      scheduleIds,
    ),
  );

/** A pet with one source of each kind, planned by a pass at `FIRST`. */
async function withSources() {
  const t = await setup();
  const { pet } = t;
  const vaccination = await t.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
    nextDueOn: '2026-12-15',
  });
  const prescription = await t.prescriptions.create({
    petId: pet.id,
    medicationName: 'Apoquel 16 mg',
    doseInstructions: '1 tablet with food',
    startsOn: '2026-12-01',
    scheduleMode: 'FIXED_DAILY',
    dailyTimes: ['08:00', '20:00'],
  });
  const custom = await t.customReminders.create({
    petId: pet.id,
    title: 'Brush teeth',
    startDate: '2026-12-04',
    startTime: '09:00',
    recurrence: 'DAILY',
  });
  // Its reminder (24 hours before, 12:00 on 3 Dec Manila) is still ahead at FIRST.
  const visit = await t.visit({ startDate: '2026-12-04', startTime: '12:00' });
  await t.remindersAt(FIRST).reconcile();
  return { ...t, vaccination, prescription, custom, visit };
}

describe('archive turns reminders off', () => {
  it('flags every schedule of the pet, including one with nothing waiting', async () => {
    const t = await withSources();
    await t.appointmentsAt(NOW).recordOutcome({
      id: t.visit.id,
      version: t.visit.version,
      outcome: 'COMPLETED',
    });
    await t.remindersAt(NOW).reconcile();
    const appointment = (await schedulesOf(t.db, t.pet.id)).find((s) => s.kind === 'APPOINTMENT')!;
    expect(
      (await occurrencesOf(t.db, [appointment.id])).filter((o) => o.state === 'PENDING'),
    ).toEqual([]);
    const pet = await t.petsAt().get(t.pet.id);

    await t.petsAt().archive({ id: pet.id, version: pet.version });

    const schedules = await schedulesOf(t.db, t.pet.id);
    expect(schedules.map((s) => s.kind)).toEqual([
      'APPOINTMENT',
      'CUSTOM',
      'PRESCRIPTION',
      'VACCINE',
    ]);
    expect(schedules.every((s) => s.suppressed_by_archive === 1)).toBe(true);
    expect(schedules.every((s) => s.schedule_version === 1)).toBe(true);
  });

  it('suppresses waiting vaccine, dose and custom reminders on the next pass', async () => {
    const t = await withSources();
    await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
    const pet = await t.petsAt().get(t.pet.id);
    await t.petsAt().archive({ id: pet.id, version: pet.version });

    await t.remindersAt(NOW).reconcile();

    const schedules = await schedulesOf(t.db, t.pet.id);
    const rows = await occurrencesOf(
      t.db,
      schedules.map((s) => s.id),
    );
    expect(rows.filter((r) => r.state === 'PENDING')).toEqual([]);
    const suppressed = new Set(
      rows.filter((r) => r.state === 'SUPPRESSED').map((r) => r.schedule_id),
    );
    for (const kind of ['VACCINE', 'PRESCRIPTION', 'CUSTOM']) {
      expect(suppressed.has(schedules.find((s) => s.kind === kind)!.id)).toBe(true);
    }
  });

  it('creates a flagged schedule for a prescription that has no doses yet', async () => {
    const t = await setup();
    const later = await t.prescriptions.create({
      petId: t.pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-25',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00'],
    });
    await t.remindersAt(FIRST).reconcile();
    expect(await schedulesOf(t.db, t.pet.id)).toEqual([]);

    const archived = await t.petsAt().archive({ id: t.pet.id, version: t.pet.version });
    const restoreAt = '2026-12-20T02:00:00.000Z';
    await t.petsAt(restoreAt).restore({ id: t.pet.id, version: archived.version });
    await t.remindersAt(restoreAt).reconcile();

    const schedules = await schedulesOf(t.db, t.pet.id);
    expect(schedules).toMatchObject([
      { kind: 'PRESCRIPTION', source_id: later.id, suppressed_by_archive: 1 },
    ]);
    expect(await occurrencesOf(t.db, [schedules[0].id])).toEqual([]);
    expect((await validDosesAfter(t.db, later.id, restoreAt)).length).toBeGreaterThan(0);
  });

  it('creates no schedule for a voided vaccination, a stopped prescription or no due date', async () => {
    const t = await setup();
    const voided = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-15',
    });
    await t.vaccines.void({ id: voided.id, version: voided.version, reason: 'Wrong pet' });
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'FVRCP',
      administeredOn: '2026-11-20',
    });
    const stopped = await t.prescriptions.create({
      petId: t.pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-01',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00'],
    });
    await t.prescriptions.stop({ id: stopped.id, version: stopped.version });

    await t.petsAt().archive({ id: t.pet.id, version: t.pet.version });

    expect(await schedulesOf(t.db, t.pet.id)).toEqual([]);
  });

  it('keeps reminders off after a restore, across passes', async () => {
    const t = await withSources();
    await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
    const pet = await t.petsAt().get(t.pet.id);
    const archived = await t.petsAt().archive({ id: pet.id, version: pet.version });
    await t.remindersAt(NOW).reconcile();

    await t.petsAt().restore({ id: pet.id, version: archived.version });
    await t.remindersAt(NOW).reconcile();
    await t.remindersAt(LATER).reconcile();

    const schedules = await schedulesOf(t.db, t.pet.id);
    const rows = await occurrencesOf(
      t.db,
      schedules.map((s) => s.id),
    );
    // The custom alert of 09:00 on 5 Dec fired before the 10:00 archive: it stays in the inbox.
    expect(rows.filter((r) => r.state === 'PENDING')).toEqual([]);
    expect(rows.filter((r) => r.state === 'AVAILABLE' && r.trigger_at_utc > NOW)).toEqual([]);
    expect(schedules.every((s) => s.suppressed_by_archive === 1)).toBe(true);
  });

  it('brings future doses back after a restore', async () => {
    const t = await withSources();
    await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
    const pet = await t.petsAt().get(t.pet.id);
    const archived = await t.petsAt().archive({ id: pet.id, version: pet.version });
    await t.remindersAt(NOW).reconcile();

    await t.petsAt(LATER).restore({ id: pet.id, version: archived.version });

    expect((await validDosesAfter(t.db, t.prescription.id, NOW)).length).toBe(0);
    await t.remindersAt(LATER).reconcile();
    expect((await validDosesAfter(t.db, t.prescription.id, LATER)).length).toBe(28);
  });

  it('hides the pet from the inbox and Care Due but keeps its doses listed', async () => {
    const t = await withSources();
    await t.remindersAt(NOW).reconcile();
    expect((await t.careDue.list({ petId: t.pet.id })).data.length).toBeGreaterThan(0);
    expect((await t.inbox.list()).data.length).toBeGreaterThan(0);
    await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
    const pet = await t.petsAt().get(t.pet.id);

    await t.petsAt().archive({ id: pet.id, version: pet.version });
    await t.remindersAt(NOW).reconcile();

    expect((await t.careDue.list()).data.filter((i) => i.petId === t.pet.id)).toEqual([]);
    expect((await t.inbox.list()).data).toEqual([]);
    expect((await t.doses.listForPrescription(t.prescription.id)).data.length).toBeGreaterThan(0);
  });
});

describe('pet.remindersOff', () => {
  it('is false for a pet never archived', async () => {
    const t = await withSources();

    expect((await t.petsAt().get(t.pet.id)).remindersOff).toBe(false);
  });

  it('is true once archived and after a restore while a source can still remind', async () => {
    const t = await withSources();
    await t.appointmentsAt(NOW).cancel({ id: t.visit.id, version: t.visit.version });
    const pet = await t.petsAt().get(t.pet.id);

    const archived = await t.petsAt().archive({ id: pet.id, version: pet.version });
    expect(archived.remindersOff).toBe(true);
    const restored = await t.petsAt().restore({ id: pet.id, version: archived.version });

    expect(restored.remindersOff).toBe(true);
  });

  it('is false after a restore when every source is dead', async () => {
    const t = await setup();
    const v = await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-15',
    });
    const archived = await t.petsAt().archive({ id: t.pet.id, version: t.pet.version });
    await t.petsAt().restore({ id: t.pet.id, version: archived.version });
    expect((await t.petsAt().get(t.pet.id)).remindersOff).toBe(true);

    await t.vaccines.void({ id: v.id, version: v.version, reason: 'Wrong pet' });

    expect((await t.petsAt().get(t.pet.id)).remindersOff).toBe(false);
  });

  it('is returned by get, list, selected and select', async () => {
    const t = await setup();
    await t.vaccines.create({
      petId: t.pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-15',
    });
    const archived = await t.petsAt().archive({ id: t.pet.id, version: t.pet.version });
    expect((await t.petsAt().list({ archived: true })).data[0].remindersOff).toBe(true);
    await t.petsAt().restore({ id: t.pet.id, version: archived.version });

    expect((await t.petsAt().get(t.pet.id)).remindersOff).toBe(true);
    expect((await t.petsAt().list()).data[0].remindersOff).toBe(true);
    expect((await t.petsAt().selected())?.remindersOff).toBe(true);
    expect((await t.petsAt().select(t.pet.id)).remindersOff).toBe(true);
  });
});

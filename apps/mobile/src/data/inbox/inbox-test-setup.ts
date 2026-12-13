// Tests only: the RM-04 inbox tests' shared setup. App code never imports this file.
import { createCustomReminderRepository } from '../custom-reminders/custom-reminder-repository';
import { createDoseRepository } from '../doses/dose-repository';
import { createPrescriptionRepository } from '../prescriptions/prescription-repository';
import { createRemindersRepository } from '../reminders/reminders-repository';
import type { SqlValue } from '../sql';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import { createInboxRepository } from './inbox-repository';

/** 08:00 on 3 Dec in Manila (UTC+8), the owner's zone. Every source is created at this time. */
export const START = '2026-12-03T00:00:00.000Z';
/** A vaccine due 10 Dec: 7 days' lead at 09:00 Manila. */
export const VACCINE_FIRES = '2026-12-03T01:00:00.000Z';
/** A one-off custom reminder at 15:00 Manila. */
export const CUSTOM_FIRES = '2026-12-03T07:00:00.000Z';
/** A daily dose at 20:00 Manila; the next one is a day later. */
export const DOSE_FIRES = '2026-12-03T12:00:00.000Z';
export const NEXT_DOSE = '2026-12-04T12:00:00.000Z';
/** A visit at 09:00 Manila on 4 Dec, and its reminder 24 hours before (the default lead). */
export const APPOINTMENT_STARTS = '2026-12-04T01:00:00.000Z';
export const APPOINTMENT_FIRES = '2026-12-03T01:00:00.000Z';
/** A supply low from its creation at START (08:00 Manila) reminds at 09:00 that day (RM-02-IN). */
export const SUPPLY_FIRES = '2026-12-03T01:00:00.000Z';

/** `minutes` after `iso`, as stored. */
export const plus = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();

export interface OccurrenceRow {
  id: string;
  owner_id: string;
  schedule_id: string;
  occurrence_key: string;
  dose_occurrence_id: string | null;
  trigger_at_utc: string;
  state: string;
  available_at: string | null;
  read_at: string | null;
  dismissed_at: string | null;
  custom_done_at: string | null;
  snoozed_from_id: string | null;
}

export async function setupInbox() {
  const data = await openReadyTestData({ now: new Date(START) });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
  const clock = (iso: string) => ({ ...data.deps, now: () => new Date(iso) });
  const inboxAt = (iso: string) => createInboxRepository(data.db, clock(iso), data.ownerId);
  const remindersAt = (iso: string) => createRemindersRepository(data.db, clock(iso), data.ownerId);
  /** One reminder pass with the clock at `iso`. */
  const pass = (iso: string) => remindersAt(iso).reconcile();
  const sql = (query: string, params: SqlValue[] = []) =>
    data.db.write(['pets', 'care_records', 'appointments', 'reminder_occurrences'], (c) =>
      c.run(query, params),
    );
  const occurrence = (id: string) =>
    data.db.read(
      async (c) =>
        (await c.get<OccurrenceRow>('SELECT * FROM reminder_occurrences WHERE id = ?', [id]))!,
    );
  /** The root occurrence of a source (care record or custom reminder) at `triggerAt`. */
  const occurrenceFor = (sourceId: string, triggerAt: string) =>
    data.db.read(
      async (c) =>
        (await c.get<OccurrenceRow>(
          `SELECT o.* FROM reminder_occurrences o
             JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
            WHERE COALESCE(s.care_record_id, s.custom_reminder_id) = ?
              AND o.trigger_at_utc = ? AND o.snoozed_from_id IS NULL
            ORDER BY o.schedule_version DESC`,
          [sourceId, triggerAt],
        ))!,
    );
  /** Every change_log row written for an occurrence. */
  const occurrenceChanges = () =>
    data.db.read((c) =>
      c.all<{ entity_id: string; entity_version: number; action: string; fields: string }>(
        `SELECT entity_id, entity_version, action, fields FROM change_log
          WHERE entity_type = 'reminder_occurrence' ORDER BY occurred_at, id`,
      ),
    );

  /** A one-off custom reminder for `petId` on 3 Dec (or `startDate`), planned by a pass at START. */
  const addCustom = async (
    options: { title?: string; startDate?: string; startTime?: string; petId?: string } = {},
  ) => {
    const startDate = options.startDate ?? '2026-12-03';
    const startTime = options.startTime ?? '15:00';
    const reminder = await data.customReminders.create({
      petId: options.petId ?? pet.id,
      title: options.title ?? 'Buy food',
      startDate,
      startTime,
      recurrence: 'NONE',
    });
    await pass(START);
    const triggerAt = new Date(`${startDate}T${startTime}:00+08:00`).toISOString();
    return { reminder, triggerAt, row: () => occurrenceFor(reminder.id, triggerAt) };
  };

  /** Rabies, due 10 Dec, planned by a pass at START. */
  const addVaccine = async () => {
    const vaccination = await data.vaccines.create({
      petId: pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-10',
    });
    await pass(START);
    return {
      vaccination,
      triggerAt: VACCINE_FIRES,
      row: () => occurrenceFor(vaccination.id, VACCINE_FIRES),
    };
  };

  /** Apoquel at 20:00 daily from 3 Dec, planned by a pass at START. */
  const addDose = async () => {
    const prescription = await data.prescriptions.create({
      petId: pet.id,
      medicationName: 'Apoquel 16 mg',
      doseInstructions: '1 tablet with food',
      startsOn: '2026-12-03',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['20:00'],
    });
    await pass(START);
    return {
      prescription,
      triggerAt: DOSE_FIRES,
      row: () => occurrenceFor(prescription.id, DOSE_FIRES),
    };
  };

  /** The Annual checkup at APPOINTMENT_STARTS, planned by a pass at START. */
  const addAppointment = async () => {
    const appointment = await data.appointments.create({
      petId: pet.id,
      title: 'Annual checkup',
      providerName: 'Harbor Vet',
      startDate: '2026-12-04',
      startTime: '09:00',
      timeZone: 'Asia/Manila',
      durationMinutes: 30,
    });
    await pass(START);
    return {
      appointment,
      triggerAt: APPOINTMENT_FIRES,
      row: () => occurrenceFor(appointment.id, APPOINTMENT_FIRES),
    };
  };

  /** The reminder of a supply's open stock alert (any type), planned by the passes so far. */
  const occurrenceForSupply = (itemId: string) =>
    data.db.read(
      async (c) =>
        (await c.get<OccurrenceRow>(
          `SELECT o.* FROM reminder_occurrences o
             JOIN reminder_schedules s ON s.owner_id = o.owner_id AND s.id = o.schedule_id
             JOIN inventory_alerts a ON a.owner_id = s.owner_id AND a.id = s.inventory_alert_id
            WHERE a.item_id = ? AND o.snoozed_from_id IS NULL
            ORDER BY o.rowid DESC`,
          [itemId],
        ))!,
    );

  /** Heartworm chews, 1 piece against a threshold of 2 (low from creation), planned at START. */
  const addLowSupply = async (
    extra: Partial<Parameters<typeof data.inventory.create>[0]> = {},
  ) => {
    const item = await data.inventory.create({
      name: 'Heartworm chews',
      category: 'MEDICATION',
      unit: 'PIECE',
      initialQuantity: 1,
      lowStockThreshold: 2,
      petIds: [pet.id],
      ...extra,
    });
    await pass(START);
    return { item, triggerAt: SUPPLY_FIRES, row: () => occurrenceForSupply(item.id) };
  };

  /** Each `fired…` adds its source and runs a pass a minute after the trigger (or at `at`). */
  const firedCustom = async (options: Parameters<typeof addCustom>[0] & { at?: string } = {}) => {
    const added = await addCustom(options);
    await pass(options.at ?? plus(added.triggerAt, 1));
    return { ...added, occ: await added.row() };
  };
  const firedVaccine = async (at = plus(VACCINE_FIRES, 1)) => {
    const added = await addVaccine();
    await pass(at);
    return { ...added, occ: await added.row() };
  };
  const firedAppointment = async (at = plus(APPOINTMENT_FIRES, 1)) => {
    const added = await addAppointment();
    await pass(at);
    return { ...added, occ: await added.row() };
  };
  const firedSupply = async (
    extra: Parameters<typeof addLowSupply>[0] = {},
    at = plus(SUPPLY_FIRES, 1),
  ) => {
    const added = await addLowSupply(extra);
    await pass(at);
    return { ...added, occ: await added.row() };
  };
  const firedDose = async (at = plus(DOSE_FIRES, 1)) => {
    const added = await addDose();
    await pass(at);
    return { ...added, occ: await added.row() };
  };

  const customRemindersAt = (iso: string) =>
    createCustomReminderRepository(data.db, clock(iso), data.ownerId);
  const prescriptionsAt = (iso: string) =>
    createPrescriptionRepository(data.db, clock(iso), data.ownerId);
  const dosesAt = (iso: string) => createDoseRepository(data.db, clock(iso), data.ownerId);

  /** Another owner's delivered custom reminder, written by SQL; returns its occurrence ID. */
  const addStrangerItem = async () => {
    const other = await addOtherOwnerPet(data.db);
    const reminderId = '01900000-0000-7000-8000-0000000000c1';
    const scheduleId = '01900000-0000-7000-8000-0000000000c2';
    const occurrenceId = '01900000-0000-7000-8000-0000000000c3';
    const at = '2026-12-03T00:00:00.000Z';
    await data.db.write(
      ['custom_reminders', 'reminder_schedules', 'reminder_occurrences'],
      async (c) => {
        await c.run(
          `INSERT INTO custom_reminders
             (id, owner_id, pet_id, title, starts_at_local, time_zone, created_at, updated_at)
           VALUES (?, ?, ?, 'Secret', '2026-12-03T09:00:00', 'UTC', ?, ?)`,
          [reminderId, other.ownerId, other.petId, at, at],
        );
        await c.run(
          `INSERT INTO reminder_schedules (id, owner_id, custom_reminder_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          [scheduleId, other.ownerId, reminderId, at, at],
        );
        await c.run(
          `INSERT INTO reminder_occurrences
             (id, owner_id, schedule_id, schedule_version, occurrence_key, trigger_at_utc, state,
              available_at, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, '2026-12-03T09:00:00.000Z', 'AVAILABLE',
                   '2026-12-03T09:00:00.000Z', ?, ?)`,
          [
            occurrenceId,
            other.ownerId,
            scheduleId,
            `custom:${reminderId}:2026-12-03T09:00`,
            at,
            at,
          ],
        );
      },
    );
    return occurrenceId;
  };

  return {
    ...data,
    pet,
    clock,
    inboxAt,
    remindersAt,
    pass,
    sql,
    occurrence,
    occurrenceFor,
    occurrenceForSupply,
    occurrenceChanges,
    addCustom,
    addVaccine,
    addDose,
    addAppointment,
    addLowSupply,
    firedCustom,
    firedSupply,
    firedVaccine,
    firedDose,
    firedAppointment,
    customRemindersAt,
    prescriptionsAt,
    dosesAt,
    addStrangerItem,
  };
}

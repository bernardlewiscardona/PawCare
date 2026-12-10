import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@pawcare/core';
import { seedAppointment } from '../appointments/appointment-test-setup';
import { DataError } from '../errors';
import { INVALID, NOT_ALLOWED } from '../shape';
import { addOtherOwnerPet, openReadyTestData } from '../testing/test-data';
import type { AppointmentStatus, CreateMedicalEventInput } from '../types';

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
const NOW = new Date('2026-12-09T12:00:00Z');
const BAD_LINK = 'Choose a completed visit for this pet.';

async function setup() {
  const data = await openReadyTestData({ now: NOW });
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const otherPet = await data.pets.create({ name: 'Rex', species: 'DOG' });
  const visit = (status: AppointmentStatus = 'COMPLETED', petId = pet.id) =>
    seedAppointment(data.db, data.ownerId, {
      petId,
      startsAt: '2026-12-08T15:00:00.000Z',
      status,
    });
  const notes = (appointmentId?: unknown): CreateMedicalEventInput =>
    ({
      petId: pet.id,
      eventType: 'DIAGNOSIS',
      title: 'Ear infection',
      occurrenceDate: '2026-12-08',
      ...(appointmentId === undefined ? {} : { appointmentId }),
    }) as CreateMedicalEventInput;
  const counts = () =>
    data.db.read((c) =>
      c.get<{ medical: number; logs: number }>(
        `SELECT (SELECT count(*) FROM medical_events) AS medical,
                (SELECT count(*) FROM change_log WHERE action = 'medical_event.created') AS logs`,
      ),
    );
  return { ...data, pet, otherPet, visit, notes, counts };
}

describe('medical events linked to a completed visit', () => {
  it('links an event to a completed visit, and every read returns the link', async () => {
    const { medical, appointments, timeline, db, pet, visit, notes } = await setup();
    const appointmentId = await visit();
    const before = await appointments.get(appointmentId);
    const event = await medical.create(notes(appointmentId));
    expect(event).toMatchObject({ appointmentId, eventType: 'DIAGNOSIS', version: 1 });
    expect(await medical.get(event.id)).toEqual(event);
    expect((await medical.listForPet(pet.id)).data).toEqual([event]);
    const entries = (await timeline.list({ petId: pet.id })).data;
    // The visit is its own entry (MR-03-AP), listed before the date-only event of its date.
    expect(entries).toMatchObject([
      { kind: 'APPOINTMENT', id: appointmentId },
      { kind: 'MEDICAL', record: { id: event.id, appointmentId } },
    ]);
    const log = await db.read((c) =>
      c.get<{ fields: string }>(
        "SELECT fields FROM change_log WHERE action = 'medical_event.created' AND entity_id = ?",
        [event.id],
      ),
    );
    expect(JSON.parse(log!.fields)).toEqual([
      'petId',
      'eventType',
      'title',
      'occurrenceDate',
      'appointmentId',
    ]);
    // Linking changes nothing on the visit itself.
    expect(await appointments.get(appointmentId)).toEqual(before);
  });

  it('links any event type, Visit included, and several events to one visit', async () => {
    const { medical, visit, notes } = await setup();
    const appointmentId = await visit();
    const first = await medical.create({ ...notes(appointmentId), eventType: 'VISIT' });
    const second = await medical.create({ ...notes(appointmentId), eventType: 'PROCEDURE' });
    expect([first.appointmentId, second.appointmentId]).toEqual([appointmentId, appointmentId]);
  });

  it("refuses a visit that isn't completed, or another pet's", async () => {
    const { medical, visit, notes, otherPet, counts } = await setup();
    const refused = [
      await visit('PLANNED'),
      await visit('MISSED'),
      await visit('CANCELED'),
      await visit('COMPLETED', otherPet.id),
    ];
    for (const appointmentId of refused) {
      const e = await rejection(medical.create(notes(appointmentId)));
      expect(e.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(fieldsOf(e)).toEqual({ appointmentId: [BAD_LINK] });
    }
    expect(await counts()).toEqual({ medical: 0, logs: 0 });
  });

  it("is NOT_FOUND for an unknown, malformed or another owner's visit", async () => {
    const { medical, db, notes, counts } = await setup();
    const other = await addOtherOwnerPet(db);
    const strangers = await seedAppointment(db, other.ownerId, {
      petId: other.petId,
      startsAt: '2026-12-08T15:00:00.000Z',
      status: 'COMPLETED',
    });
    for (const appointmentId of [strangers, '01900000-0000-7000-8000-0000000000ff', 'nope']) {
      const e = await rejection(medical.create(notes(appointmentId)));
      expect(e.code).toBe(ErrorCode.NOT_FOUND);
    }
    expect(await counts()).toEqual({ medical: 0, logs: 0 });
  });

  it('reports a bad link before the field rules', async () => {
    const { medical, visit, notes } = await setup();
    const planned = await visit('PLANNED');
    const e = await rejection(medical.create({ ...notes(planned), title: '   ' }));
    expect(fieldsOf(e)).toEqual({ appointmentId: [BAD_LINK] });
  });

  it('refuses an appointmentId that is not a string', async () => {
    const { medical, notes } = await setup();
    for (const appointmentId of [42, null]) {
      const e = await rejection(medical.create(notes(appointmentId)));
      expect(fieldsOf(e)).toEqual({ appointmentId: [INVALID] });
    }
  });

  it('keeps the link fixed through edits and voiding', async () => {
    const { medical, visit, notes } = await setup();
    const appointmentId = await visit();
    const another = await visit();
    const event = await medical.create(notes(appointmentId));
    const e = await rejection(
      medical.update({ id: event.id, version: 1, appointmentId: another } as never),
    );
    expect(fieldsOf(e)).toEqual({ appointmentId: [NOT_ALLOWED] });
    const edited = await medical.update({ id: event.id, version: 1, title: 'Otitis externa' });
    expect(edited).toMatchObject({ title: 'Otitis externa', appointmentId, version: 2 });
    const voided = await medical.void({ id: event.id, version: 2, reason: 'Wrong pet' });
    expect(voided).toMatchObject({ status: 'VOIDED', appointmentId });
  });

  it('says null for an event with no visit', async () => {
    const { medical, notes } = await setup();
    expect((await medical.create(notes())).appointmentId).toBeNull();
  });
});

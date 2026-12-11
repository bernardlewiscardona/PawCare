import { describe, expect, it } from 'vitest';
import type { DataError } from '../errors';
import { INVALID, NOT_ALLOWED } from '../shape';
import { addOtherOwnerPet } from '../testing/test-data';
import { NOW, STALE, VOIDED, currentOf, failure, fieldsOf, setup } from './edit-fixture';
import { createPrescriptionRepository } from './prescription-repository';

const START_AFTER_END = "The start date can't be after the end date.";
const END_BEFORE_START = "The end date can't be before the start date.";
const LOGGED_BEFORE = 'A dose was already logged before this date. Choose an earlier start date.';
const LOGGED_AFTER = 'A dose was already logged after this date. Choose a later end date.';
const warningsOf = (e: DataError) => (e.details as { warnings: Record<string, string[]> }).warnings;

describe('prescriptions.update: fields', () => {
  it('corrects the text fields without touching the schedule', async () => {
    const t = await setup();
    const p = await t.seeded();
    const before = (await t.logs()).length;
    const updated = await t.at().update({
      id: p.id,
      version: 1,
      medicationName: 'Apoquel 5.4 mg',
      doseInstructions: 'Half a tablet',
      prescriberName: null,
    });
    expect(updated).toMatchObject({
      medicationName: 'Apoquel 5.4 mg',
      doseInstructions: 'Half a tablet',
      prescriberName: null,
      version: 2,
      updatedAt: NOW,
      dailyTimes: ['08:00', '20:00'],
    });
    expect(await t.at().get(p.id)).toEqual(updated);
    expect(await t.scheduleVersion(p.id)).toBe(1);
    expect((await t.logs()).slice(before)).toEqual([
      {
        action: 'prescription.updated',
        entity_id: p.id,
        entity_version: 2,
        fields: '["medicationName","doseInstructions","prescriberName"]',
      },
    ]);
  });

  it('a blank prescriber clears it', async () => {
    const t = await setup();
    const p = await t.seeded();
    const updated = await t.at().update({ id: p.id, version: 1, prescriberName: '  ' });
    expect(updated.prescriberName).toBeNull();
  });

  it('changes the dates and times and the pass follows', async () => {
    const t = await setup();
    const p = await t.seeded();
    const before = await t.doses(p.id);
    const before_logs = (await t.logs()).length;
    const updated = await t.at().update({
      id: p.id,
      version: 1,
      startsOn: '2026-11-30',
      endsOn: '2026-12-10',
      dailyTimes: ['09:00'],
    });
    expect(updated).toMatchObject({
      startsOn: '2026-11-30',
      endsOn: '2026-12-10',
      dailyTimes: ['09:00'],
      version: 2,
    });
    expect(await t.scheduleVersion(p.id)).toBe(2);
    const record = await t.db.read((c) =>
      c.get<{ occurrence_date: string }>('SELECT occurrence_date FROM care_records WHERE id = ?', [
        p.id,
      ]),
    );
    expect(record!.occurrence_date).toBe('2026-11-30');
    expect((await t.logs()).slice(before_logs).map((l) => l.fields)).toEqual([
      '["startsOn","endsOn","dailyTimes","scheduleVersion"]',
    ]);

    await t.reminders().reconcile();
    const after = await t.doses(p.id);
    const future = after
      .filter((d) => d.scheduled_at_utc > NOW && d.invalidated_at === null)
      .map((d) => d.scheduled_at_utc);
    expect(future).toEqual(
      ['06', '07', '08', '09', '10'].map((day) => `2026-12-${day}T01:00:00.000Z`),
    );
    // Past doses stay as they were.
    for (const d of before.filter((b) => b.scheduled_at_utc <= NOW)) {
      expect(after.find((a) => a.id === d.id)).toEqual(d);
    }
  });

  it('returns the record unchanged when nothing changed', async () => {
    const t = await setup();
    const p = await t.seeded();
    const current = await t.at().get(p.id);
    const before = (await t.logs()).length;
    const same = {
      id: p.id,
      medicationName: p.medicationName,
      doseInstructions: p.doseInstructions,
      prescriberName: p.prescriberName,
      startsOn: p.startsOn,
      endsOn: null,
      scheduleMode: p.scheduleMode,
      dailyTimes: ['20:00', '08:00'],
    };
    expect(await t.at().update({ ...same, version: 1 })).toEqual(current);
    expect((await t.logs()).length).toBe(before);
    expect(await t.scheduleVersion(p.id)).toBe(1);
    const stale = await failure(t.at().update({ ...same, version: 2 }));
    expect([stale.code, stale.message]).toEqual(['CONFLICT', STALE]);
  });

  it('keeps fields not sent', async () => {
    const t = await setup();
    const p = await t.seeded({ endsOn: '2026-12-20' });
    const updated = await t.at().update({ id: p.id, version: 1, doseInstructions: 'Two tablets' });
    const { doseInstructions: _a, version: _b, updatedAt: _c, ...rest } = updated;
    const { doseInstructions: _d, version: _e, updatedAt: _f, ...was } = await t.at().get(p.id);
    expect(rest).toEqual(was);
    expect(updated).toMatchObject({
      medicationName: p.medicationName,
      prescriberName: 'Dr Reyes',
      startsOn: '2026-12-01',
      endsOn: '2026-12-20',
      scheduleMode: 'FIXED_DAILY',
      dailyTimes: ['08:00', '20:00'],
    });
  });

  it('applies the field rules together', async () => {
    const t = await setup();
    const p = await t.seeded();
    const e = await failure(
      t.at().update({
        id: p.id,
        version: 1,
        medicationName: '',
        doseInstructions: 'x'.repeat(2001),
        dailyTimes: ['08:00', '08:00'],
      }),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(fieldsOf(e)).sort()).toEqual([
      'dailyTimes',
      'doseInstructions',
      'medicationName',
    ]);
  });

  it('checks the dates against each other', async () => {
    const t = await setup();
    const p = await t.seeded();
    const end = await failure(t.at().update({ id: p.id, version: 1, endsOn: '2026-11-30' }));
    expect(fieldsOf(end)).toEqual({ endsOn: [END_BEFORE_START] });
    const q = await t.seeded({ endsOn: '2026-12-10' });
    const start = await failure(t.at().update({ id: q.id, version: 1, startsOn: '2026-12-11' }));
    expect(fieldsOf(start)).toEqual({ startsOn: [START_AFTER_END] });
  });
});

describe('prescriptions.update: logged doses', () => {
  it('refuses dates that leave a logged dose outside', async () => {
    const t = await setup();
    const p = await t.seeded();
    await t.log('2026-12-04T12:00:00.000Z'); // 20:00 on 4 Dec in Manila
    const start = await failure(t.at().update({ id: p.id, version: 1, startsOn: '2026-12-05' }));
    expect([start.code, fieldsOf(start)]).toEqual([
      'VALIDATION_FAILED',
      { startsOn: [LOGGED_BEFORE] },
    ]);
    const end = await failure(t.at().update({ id: p.id, version: 1, endsOn: '2026-12-03' }));
    expect(fieldsOf(end)).toEqual({ endsOn: [LOGGED_AFTER] });
    const saved = await t
      .at()
      .update({ id: p.id, version: 1, startsOn: '2026-12-04', endsOn: '2026-12-04' });
    expect([saved.startsOn, saved.endsOn]).toEqual(['2026-12-04', '2026-12-04']);
  });

  it("compares logged doses in the prescription's zone", async () => {
    const t = await setup();
    const p = await t.seeded({ dailyTimes: ['07:00'] });
    // 07:00 on 4 Dec in Manila: its UTC date is 3 Dec.
    await t.log('2026-12-03T23:00:00.000Z');
    const e = await failure(t.at().update({ id: p.id, version: 1, endsOn: '2026-12-03' }));
    expect(fieldsOf(e)).toEqual({ endsOn: [LOGGED_AFTER] });
  });
});

describe('prescriptions.update: schedule mode', () => {
  it('switching to As needed clears the times', async () => {
    const t = await setup();
    const p = await t.seeded();
    const updated = await t.at().update({ id: p.id, version: 1, scheduleMode: 'AS_NEEDED' });
    expect([updated.scheduleMode, updated.dailyTimes]).toEqual(['AS_NEEDED', []]);
    const times = await t.db.read((c) =>
      c.all('SELECT * FROM prescription_times WHERE prescription_id = ?', [p.id]),
    );
    expect(times).toEqual([]);
    await t.reminders().reconcile();
    const doses = await t.doses(p.id);
    expect(doses.filter((d) => d.scheduled_at_utc > NOW && d.invalidated_at === null)).toEqual([]);
    const past = doses.find((d) => d.scheduled_at_utc === '2026-12-04T12:00:00.000Z')!;
    expect(past.invalidated_at).toBeNull();
    const listed = await t.dosesAt().listForPrescription(p.id);
    expect(listed.data.map((d) => d.id)).toContain(past.id);
    const logged = await t.dosesAt().log({ doseId: past.id, status: 'TAKEN' });
    expect(logged.log!.status).toBe('TAKEN');
  });

  it('switching to a daily schedule needs times', async () => {
    const t = await setup();
    const p = await t.seeded({ scheduleMode: 'AS_NEEDED', dailyTimes: undefined });
    const e = await failure(t.at().update({ id: p.id, version: 1, scheduleMode: 'FIXED_DAILY' }));
    expect([e.code, Object.keys(fieldsOf(e))]).toEqual(['VALIDATION_FAILED', ['dailyTimes']]);
    const saved = await t
      .at()
      .update({ id: p.id, version: 1, scheduleMode: 'FIXED_DAILY', dailyTimes: ['08:00'] });
    expect(saved.dailyTimes).toEqual(['08:00']);
    await t.reminders().reconcile();
    const future = (await t.doses(p.id)).filter(
      (d) => d.scheduled_at_utc > NOW && d.invalidated_at === null,
    );
    expect(future.length).toBeGreaterThan(0);
  });
});

describe('prescriptions.update: warnings, lifecycle and refusals', () => {
  it('warns about a start before birth only when the start changes', async () => {
    const t = await setup();
    const p = await t.seeded();
    const e = await failure(t.at().update({ id: p.id, version: 1, startsOn: '2019-01-01' }));
    expect([e.code, Object.keys(warningsOf(e))]).toEqual(['CONFIRMATION_REQUIRED', ['startsOn']]);
    const saved = await t
      .at()
      .update({ id: p.id, version: 1, startsOn: '2019-01-01', confirmBeforeBirth: true });
    expect(saved.startsOn).toBe('2019-01-01');
    const again = await t.at().update({ id: p.id, version: 2, doseInstructions: 'Half a tablet' });
    expect(again.version).toBe(3);
  });

  it('corrects an Ended prescription', async () => {
    const t = await setup();
    const p = await t.seeded();
    const ended = await t.at().update({ id: p.id, version: 1, endsOn: '2026-12-03' });
    expect(ended.lifecycle).toBe('ENDED');
    const active = await t.at().update({ id: p.id, version: 2, endsOn: '2026-12-20' });
    expect(active.lifecycle).toBe('ACTIVE');
  });

  it('refuses a voided, stale, unknown or archived-pet prescription', async () => {
    const t = await setup();
    const p = await t.seeded();
    const q = await t.rx({ medicationName: 'Cerenia' });
    await t.at().void({ id: p.id, version: 1, reason: 'Wrong pet' });
    const voided = await failure(t.at().update({ id: p.id, version: 2, doseInstructions: 'x' }));
    expect([voided.code, voided.message, currentOf(voided).status]).toEqual([
      'CONFLICT',
      VOIDED,
      'VOIDED',
    ]);
    const stale = await failure(t.at().update({ id: q.id, version: 2, doseInstructions: 'x' }));
    expect([stale.code, stale.message, currentOf(stale).version]).toEqual(['CONFLICT', STALE, 1]);

    const other = await addOtherOwnerPet(t.db);
    const theirs = await createPrescriptionRepository(t.db, t.deps, other.ownerId).create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: 'x',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
    });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', theirs.id]) {
      const e = await failure(t.at().update({ id, version: 1, doseInstructions: 'x' }));
      expect([e.code, e.details]).toEqual(['NOT_FOUND', null]);
    }
    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, t.pet.id]);
    const archived = await failure(t.at().update({ id: q.id, version: 1, doseInstructions: 'x' }));
    expect(archived.code).toBe('NOT_FOUND');
  });

  it('reads the clock once per save', async () => {
    const t = await setup();
    const p = await t.seeded();
    let tick = 0;
    const ticking = () => new Date(Date.parse(NOW) + 1000 * tick++);
    const repo = createPrescriptionRepository(t.db, { ...t.deps, now: ticking }, t.ownerId);
    const updated = await repo.update({ id: p.id, version: 1, doseInstructions: 'Half a tablet' });
    expect(updated.updatedAt).toBe(NOW);
    const first = tick;
    const voided = await repo.void({ id: p.id, version: 2, reason: 'Wrong pet' });
    expect(voided.voidedAt).toBe(new Date(Date.parse(NOW) + 1000 * first).toISOString());
  });

  it('refuses a bad shape', async () => {
    const t = await setup();
    const p = await t.seeded();
    const cases: [Record<string, unknown>, Record<string, string[]>][] = [
      [{ petId: t.pet.id }, { petId: [NOT_ALLOWED] }],
      [{ medicationName: null }, { medicationName: [INVALID] }],
      [{ scheduleMode: 'WEEKLY' }, { scheduleMode: [INVALID] }],
      [{ stoppedAt: '2026-12-01T00:00:00.000Z' }, { stoppedAt: [INVALID] }],
      [{ dailyTimes: '08:00' }, { dailyTimes: [INVALID] }],
      [{ confirmBeforeBirth: 'yes' }, { confirmBeforeBirth: [INVALID] }],
    ];
    for (const [extra, fields] of cases) {
      const e = await failure(t.at().update({ id: p.id, version: 1, ...extra } as never));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', fields]);
    }
  });
});

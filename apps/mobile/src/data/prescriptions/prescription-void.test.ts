import { describe, expect, it } from 'vitest';
import { INVALID, NOT_ALLOWED, REQUIRED, VERSION } from '../shape';
import { addOtherOwnerPet } from '../testing/test-data';
import { NOW, REASON, STALE, VOIDED, currentOf, failure, fieldsOf, setup } from './edit-fixture';
import { createPrescriptionRepository } from './prescription-repository';

describe('prescriptions.void', () => {
  it('voids with a reason', async () => {
    const t = await setup();
    const p = await t.seeded();
    const before = (await t.logs()).length;
    const voided = await t.at().void({ id: p.id, version: 1, reason: ' Wrong pet ' });
    expect(voided).toMatchObject({
      status: 'VOIDED',
      voidReason: 'Wrong pet',
      voidedAt: NOW,
      updatedAt: NOW,
      version: 2,
      medicationName: p.medicationName,
    });
    expect(await t.at().get(p.id)).toEqual(voided);
    const logs = (await t.logs()).slice(before);
    expect(logs).toEqual([
      {
        action: 'prescription.voided',
        entity_id: p.id,
        entity_version: 2,
        fields: '["status","voidReason"]',
      },
    ]);
  });

  it('its future doses and reminders end, past and logged doses stay', async () => {
    const t = await setup();
    const p = await t.seeded();
    const logged = await t.log('2026-12-04T00:00:00.000Z');
    await t.reminders().reconcile();
    expect((await t.pending(p.id)).length).toBeGreaterThan(0);
    const before = await t.doses(p.id);

    await t.at().void({ id: p.id, version: 1, reason: 'Entered twice' });
    await t.reminders().reconcile();

    const after = await t.doses(p.id);
    for (const d of after) {
      const was = before.find((b) => b.id === d.id)!;
      if (d.scheduled_at_utc > NOW) expect(d.invalidated_at).not.toBeNull();
      else expect(d.invalidated_at).toBe(was.invalidated_at);
    }
    expect(await t.pending(p.id)).toEqual([]);

    const doses = t.dosesAt(NOW);
    const listed = await doses.listForPrescription(p.id);
    expect(listed.data.some((d) => d.id === logged && d.log?.status === 'TAKEN')).toBe(true);
    const unlogged = after.find(
      (d) => d.scheduled_at_utc <= NOW && d.invalidated_at === null && d.id !== logged,
    )!;
    const refused = await failure(doses.log({ doseId: unlogged.id, status: 'TAKEN' }));
    expect([refused.code, fieldsOf(refused)]).toEqual([
      'VALIDATION_FAILED',
      { doseId: ['This treatment was voided.'] },
    ]);
    const due = await t.careDueAt(NOW).list();
    expect(JSON.stringify(due)).not.toContain(p.id);
  });

  it('voids a stopped prescription and its reminders end', async () => {
    const t = await setup();
    const p = await t.seeded();
    const stopped = await t.at().stop({ id: p.id, version: 1 });
    // No pass since the Stop: the reminders made at the first pass are still pending.
    expect((await t.pending(p.id)).length).toBeGreaterThan(0);
    const voided = await t.at().void({ id: p.id, version: stopped.version, reason: 'Wrong pet' });
    expect([voided.status, voided.lifecycle]).toEqual(['VOIDED', 'STOPPED']);
    await t.reminders().reconcile();
    expect(await t.pending(p.id)).toEqual([]);
    const past = (await t.doses(p.id)).find(
      (d) => d.scheduled_at_utc < NOW && d.invalidated_at === null,
    )!;
    const refused = await failure(t.dosesAt().log({ doseId: past.id, status: 'TAKEN' }));
    expect(fieldsOf(refused)).toEqual({ doseId: ['This treatment was voided.'] });
  });

  it('refuses a reason that is empty or over 500 characters', async () => {
    const t = await setup();
    const p = await t.seeded();
    const snapshot = () =>
      t.db.read(async (c) => ({
        records: await c.all('SELECT * FROM care_records ORDER BY id'),
        logs: await c.all('SELECT * FROM change_log ORDER BY rowid'),
      }));
    const before = await snapshot();
    for (const reason of ['  ', 'x'.repeat(501)]) {
      const e = await failure(t.at().void({ id: p.id, version: 1, reason }));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { reason: REASON }]);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a voided or stale prescription with the current record', async () => {
    const t = await setup();
    const p = await t.seeded();
    const other = await t.rx({ medicationName: 'Cerenia' });
    await t.at().void({ id: p.id, version: 1, reason: 'Wrong pet' });
    const again = await failure(t.at().void({ id: p.id, version: 1, reason: 'Again' }));
    expect([again.code, again.message, currentOf(again).status]).toEqual([
      'CONFLICT',
      VOIDED,
      'VOIDED',
    ]);
    await t.sql('UPDATE care_records SET version = 2 WHERE id = ?', [other.id]);
    const stale = await failure(t.at().void({ id: other.id, version: 1, reason: 'x' }));
    expect([stale.code, stale.message, currentOf(stale).version]).toEqual(['CONFLICT', STALE, 2]);
  });

  it("hides another owner's, unknown, malformed and archived-pet prescriptions", async () => {
    const t = await setup();
    const p = await t.seeded();
    const other = await addOtherOwnerPet(t.db);
    const theirs = await createPrescriptionRepository(t.db, t.deps, other.ownerId).create({
      petId: other.petId,
      medicationName: 'Theirs',
      doseInstructions: 'x',
      startsOn: '2026-12-01',
      scheduleMode: 'AS_NEEDED',
    });
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', theirs.id]) {
      const e = await failure(t.at().void({ id, version: 1, reason: 'x' }));
      expect([e.code, e.message, e.details]).toEqual(['NOT_FOUND', 'Not found', null]);
    }
    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [NOW, t.pet.id]);
    const archived = await failure(t.at().void({ id: p.id, version: 1, reason: 'x' }));
    expect(archived.code).toBe('NOT_FOUND');
  });

  it('refuses a bad shape', async () => {
    const t = await setup();
    const p = await t.seeded();
    const cases: [unknown, Record<string, string[]>][] = [
      [{ id: p.id, version: 1 }, { reason: [REQUIRED] }],
      [{ id: p.id, version: 1, reason: 5 }, { reason: [INVALID] }],
      [{ id: p.id, version: 1, reason: 'x', extra: 1 }, { extra: [NOT_ALLOWED] }],
      [{ id: p.id, reason: 'x' }, { version: [VERSION] }],
    ];
    for (const [input, fields] of cases) {
      const e = await failure(t.at().void(input as never));
      expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', fields]);
    }
  });
});

describe('prescriptions.listForPet: voided', () => {
  it('lists voided prescriptions only when asked', async () => {
    const t = await setup();
    const a = await t.rx({ startsOn: '2026-11-01' });
    const b = await t.rx({ startsOn: '2026-11-15' });
    const c = await t.rx({ startsOn: '2026-12-01' });
    await t.at().void({ id: b.id, version: 1, reason: 'Entered twice' });
    const repo = t.at();
    expect((await repo.listForPet(t.pet.id)).data.map((p) => p.id)).toEqual([c.id, a.id]);
    const all = await repo.listForPet(t.pet.id, { includeVoided: true });
    expect(all.data.map((p) => [p.id, p.status])).toEqual([
      [c.id, 'ACTIVE'],
      [b.id, 'VOIDED'],
      [a.id, 'ACTIVE'],
    ]);
    const bad = await failure(repo.listForPet(t.pet.id, { includeVoided: 'yes' as never }));
    expect([bad.code, Object.keys(fieldsOf(bad))]).toEqual([
      'VALIDATION_FAILED',
      ['includeVoided'],
    ]);
    const page = await repo.listForPet(t.pet.id, { includeVoided: true, cursor: b.id });
    expect(page.data.map((p) => p.id)).toEqual([a.id]);
  });
});

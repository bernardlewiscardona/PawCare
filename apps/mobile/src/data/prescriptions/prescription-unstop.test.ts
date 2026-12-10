import { describe, expect, it } from 'vitest';
import { NOW, STALE, failure, fieldsOf, setup } from './edit-fixture';

const STOPPED_BEFORE =
  'The treatment was stopped before this date. Choose an earlier start date, or undo the stop.';
// Manila: 09:00 on 4 Dec is 01:00Z; doses at 08:00 and 20:00 are 00:00Z and 12:00Z.
const STOP_AT = { date: '2026-12-04', time: '09:00' };
const BEFORE_STOP = '2026-12-04T00:00:00.000Z';
const CANCELLED_PAST = ['2026-12-04T12:00:00.000Z', '2026-12-05T00:00:00.000Z'];

async function stoppedSetup(at = STOP_AT) {
  const t = await setup();
  const p = await t.seeded();
  const stopped = await t.at().stop({ id: p.id, version: 1, at });
  const valid = async (instant: string) =>
    (await t.doses(p.id)).filter(
      (d) => d.scheduled_at_utc === instant && d.invalidated_at === null,
    );
  return { ...t, p, stopped, valid };
}

describe('prescriptions.update: undo a Stop', () => {
  it('undoes a Stop and brings back the doses it cancelled', async () => {
    const t = await stoppedSetup();
    expect(t.stopped.stoppedAt).toBe('2026-12-04T01:00:00.000Z');
    for (const instant of CANCELLED_PAST) expect(await t.valid(instant)).toEqual([]);
    const beforeDose = (await t.valid(BEFORE_STOP))[0]!;
    const before = (await t.logs()).length;

    const resumed = await t.at().update({ id: t.p.id, version: 2, stoppedAt: null });
    expect([resumed.stoppedAt, resumed.lifecycle, resumed.version]).toEqual([null, 'ACTIVE', 3]);
    expect(await t.scheduleVersion(t.p.id)).toBe(3);
    expect((await t.logs()).slice(before).map((l) => [l.action, l.fields])).toEqual([
      ['prescription.updated', '["stoppedAt","scheduleVersion"]'],
    ]);
    for (const instant of CANCELLED_PAST) expect(await t.valid(instant)).toHaveLength(1);
    expect(await t.valid(BEFORE_STOP)).toEqual([beforeDose]);

    await t.reminders().reconcile();
    const future = (await t.doses(t.p.id)).filter(
      (d) => d.scheduled_at_utc > NOW && d.invalidated_at === null,
    );
    expect(future.length).toBeGreaterThan(0);
    expect(future.every((d) => d.schedule_version === 3)).toBe(true);
  });

  it('restores the dose at exactly the stop time', async () => {
    const t = await stoppedSetup({ date: '2026-12-04', time: '20:00' });
    expect(t.stopped.stoppedAt).toBe('2026-12-04T12:00:00.000Z');
    expect(await t.valid('2026-12-04T12:00:00.000Z')).toEqual([]);
    await t.at().update({ id: t.p.id, version: 2, stoppedAt: null });
    expect(await t.valid('2026-12-04T12:00:00.000Z')).toHaveLength(1);
  });

  it('restores only doses at the corrected times and invents none', async () => {
    const t = await stoppedSetup();
    const count = (await t.doses(t.p.id)).length;
    await t
      .at()
      .update({ id: t.p.id, version: 2, stoppedAt: null, dailyTimes: ['09:00', '20:00'] });
    expect(await t.valid('2026-12-04T12:00:00.000Z')).toHaveLength(1);
    expect(await t.valid('2026-12-05T00:00:00.000Z')).toEqual([]);
    const all = await t.doses(t.p.id);
    expect(all.some((d) => d.scheduled_at_utc === '2026-12-05T01:00:00.000Z')).toBe(false);
    expect(all).toHaveLength(count);
  });

  it("restored doses don't alert and don't duplicate", async () => {
    const t = await stoppedSetup();
    await t.at().update({ id: t.p.id, version: 2, stoppedAt: null });
    const restored = (await t.doses(t.p.id))
      .filter((d) => CANCELLED_PAST.includes(d.scheduled_at_utc) && d.invalidated_at === null)
      .map((d) => d.id);
    expect(restored).toHaveLength(2);
    await t.reminders().reconcile();
    const pending = await t.pending(t.p.id);
    expect(pending.length).toBeGreaterThan(0);
    for (const r of pending) expect(restored).not.toContain(r.dose_occurrence_id);
    const duplicates = await t.db.read((c) =>
      c.all(
        `SELECT scheduled_at_utc FROM dose_occurrences
          WHERE prescription_id = ? AND invalidated_at IS NULL
          GROUP BY scheduled_at_utc HAVING count(*) > 1`,
        [t.p.id],
      ),
    );
    expect(duplicates).toEqual([]);
    expect(JSON.stringify(await t.careDueAt().list())).toContain(t.p.id);
  });

  it('restores one dose per instant, the newest version', async () => {
    const t = await stoppedSetup();
    const instant = '2026-12-04T12:00:00.000Z';
    const older = (await t.doses(t.p.id)).find((d) => d.scheduled_at_utc === instant)!;
    const newer = t.deps.newId();
    await t.sql(
      `INSERT INTO dose_occurrences
         (id, owner_id, prescription_id, scheduled_at_utc, schedule_version, invalidated_at, created_at)
       VALUES (?, ?, ?, ?, 2, ?, ?)`,
      [newer, t.ownerId, t.p.id, instant, NOW, NOW],
    );
    await t.at().update({ id: t.p.id, version: 2, stoppedAt: null });
    const rows = (await t.doses(t.p.id)).filter((d) => d.scheduled_at_utc === instant);
    expect(rows.find((d) => d.id === newer)!.invalidated_at).toBeNull();
    expect(rows.find((d) => d.id === older.id)!.invalidated_at).not.toBeNull();
  });

  it('undoing the Stop of an As needed correction restores nothing', async () => {
    const t = await stoppedSetup();
    const before = await t.doses(t.p.id);
    await t.at().update({ id: t.p.id, version: 2, stoppedAt: null, scheduleMode: 'AS_NEEDED' });
    expect(await t.doses(t.p.id)).toEqual(before);
  });

  it("stoppedAt null on a prescription that isn't stopped is no change", async () => {
    const t = await setup();
    const p = await t.seeded();
    const current = await t.at().get(p.id);
    const before = (await t.logs()).length;
    expect(await t.at().update({ id: p.id, version: 1, stoppedAt: null })).toEqual(current);
    expect((await t.logs()).length).toBe(before);
  });

  it("keeps a stopped prescription's start before its stop", async () => {
    const t = await stoppedSetup();
    const e = await failure(t.at().update({ id: t.p.id, version: 2, startsOn: '2026-12-05' }));
    expect([e.code, fieldsOf(e)]).toEqual(['VALIDATION_FAILED', { startsOn: [STOPPED_BEFORE] }]);
    const earlier = await t.at().update({ id: t.p.id, version: 2, startsOn: '2026-12-04' });
    expect(earlier.startsOn).toBe('2026-12-04');
    const saved = await t
      .at()
      .update({ id: t.p.id, version: 3, startsOn: '2026-12-05', stoppedAt: null });
    expect([saved.startsOn, saved.stoppedAt]).toEqual(['2026-12-05', null]);
  });

  it('refuses an undo with a stale version', async () => {
    const t = await stoppedSetup();
    const before = await t.doses(t.p.id);
    const e = await failure(t.at().update({ id: t.p.id, version: 1, stoppedAt: null }));
    expect([e.code, e.message]).toEqual(['CONFLICT', STALE]);
    expect(await t.doses(t.p.id)).toEqual(before);
  });
});

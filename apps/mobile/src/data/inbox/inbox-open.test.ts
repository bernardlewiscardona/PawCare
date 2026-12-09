import { describe, expect, it } from 'vitest';
import { DEFAULT_ADAPTERS } from '../reminders/reminders-repository';
import type { SourceAdapter } from '../reminders/source';
import { createInboxRepository } from './inbox-repository';
import {
  CUSTOM_FIRES,
  DOSE_FIRES,
  START,
  VACCINE_FIRES,
  plus,
  setupInbox,
} from './inbox-test-setup';

type Setup = Awaited<ReturnType<typeof setupInbox>>;

/** Every care and source table, to show that opening changes none of them. */
const careSnapshot = (t: Setup) =>
  t.db.read(async (c) => {
    const out: Record<string, unknown[]> = {};
    for (const table of [
      'care_records',
      'vaccinations',
      'vaccine_due_items',
      'prescriptions',
      'dose_occurrences',
      'dose_logs',
      'custom_reminders',
      'reminder_schedules',
    ]) {
      out[table] = await c.all(`SELECT * FROM ${table} ORDER BY rowid`);
    }
    return out;
  });

const UNAVAILABLE = { item: null, source: { available: false } };

describe('inbox: open', () => {
  it('marks an item read once and returns its source', async () => {
    const t = await setupInbox();
    const { occ, reminder } = await t.firedCustom();
    const first = plus(CUSTOM_FIRES, 5);

    const opened = await t.inboxAt(first).open(occ.id);
    expect(opened.source).toEqual(await t.remindersAt(first).checkSource(occ.id));
    expect(opened.source).toEqual({
      available: true,
      kind: 'CUSTOM',
      petId: t.pet.id,
      customReminderId: reminder.id,
    });
    expect(opened.item).toMatchObject({ id: occ.id, kind: 'CUSTOM', readAt: first });

    const again = await t.inboxAt(plus(CUSTOM_FIRES, 9)).open(occ.id);
    expect(again.item!.readAt).toBe(first);
    expect((await t.occurrence(occ.id)).read_at).toBe(first);
    expect(await t.occurrenceChanges()).toEqual([
      {
        entity_id: occ.id,
        entity_version: 1,
        action: 'reminder_occurrence.read',
        fields: '["readAt"]',
      },
    ]);
  });

  it('delivers a tapped notification before the pass ran', async () => {
    const t = await setupInbox();
    const custom = await t.addCustom();
    const pending = await custom.row();
    expect(pending.state).toBe('PENDING');
    await t.remindersAt(START).recordHandoffs([pending.id]);

    const tapped = plus(CUSTOM_FIRES, 2);
    const opened = await t.inboxAt(tapped).open(pending.id);
    expect(opened.item).toMatchObject({
      id: pending.id,
      triggerAt: CUSTOM_FIRES,
      availableAt: CUSTOM_FIRES,
      readAt: tapped,
      delayed: false,
    });
    expect(opened.source).toMatchObject({ available: true, kind: 'CUSTOM' });
    expect(await t.occurrence(pending.id)).toMatchObject({
      state: 'AVAILABLE',
      available_at: CUSTOM_FIRES,
      read_at: tapped,
    });
  });

  it('answers from the stored row when the reminder pass fails', async () => {
    const t = await setupInbox();
    const custom = await t.addCustom();
    const pending = await custom.row();
    expect(pending.state).toBe('PENDING');
    const throwing: SourceAdapter = {
      kind: 'VACCINE',
      desired: () => Promise.reject(new Error('source failed')),
    };
    const stored = () =>
      t.db.read(async (c) => ({
        schedules: await c.all('SELECT * FROM reminder_schedules ORDER BY id'),
        occurrences: await c.all('SELECT * FROM reminder_occurrences ORDER BY id'),
        doses: await c.all('SELECT * FROM dose_occurrences ORDER BY id'),
        changes: await c.all('SELECT * FROM change_log ORDER BY rowid'),
      }));
    const before = await stored();

    const tapped = plus(CUSTOM_FIRES, 2);
    const inbox = createInboxRepository(t.db, t.clock(tapped), t.ownerId, [
      throwing,
      ...DEFAULT_ADAPTERS,
    ]);
    const opened = await inbox.open(pending.id);
    expect(opened).toEqual({
      item: null,
      source: await t.remindersAt(tapped).checkSource(pending.id),
    });
    expect(opened.source).toMatchObject({ available: true, kind: 'CUSTOM' });
    expect(await stored()).toEqual(before);
  });

  it('says unavailable without acting', async () => {
    // A voided vaccine.
    const v = await setupInbox();
    const vaccine = await v.firedVaccine();
    await v.sql(
      `UPDATE care_records SET status = 'VOIDED', void_reason = 'Typo', voided_at = ? WHERE id = ?`,
      [plus(VACCINE_FIRES, 2), vaccine.vaccination.id],
    );
    // A prescription stopped before the dose was due.
    const p = await setupInbox();
    const dose = await p.firedDose();
    const rx = await p.prescriptions.get(dose.prescription.id);
    await p.prescriptionsAt(plus(DOSE_FIRES, 2)).stop({
      id: rx.id,
      version: rx.version,
      at: { date: '2026-12-03', time: '19:00' },
    });
    // A custom reminder the owner turned off.
    const c = await setupInbox();
    const custom = await c.firedCustom();
    await c
      .customRemindersAt(plus(CUSTOM_FIRES, 2))
      .setEnabled({ id: custom.reminder.id, version: custom.reminder.version, enabled: false });

    for (const [t, occ, fired] of [
      [v, vaccine.occ, VACCINE_FIRES],
      [p, dose.occ, DOSE_FIRES],
      [c, custom.occ, CUSTOM_FIRES],
    ] as const) {
      const before = await careSnapshot(t);
      const at = plus(fired, 10);
      const opened = await t.inboxAt(at).open(occ.id);
      expect(opened.source).toEqual({ available: false });
      expect(opened.item).toMatchObject({ id: occ.id, readAt: at });
      expect(await careSnapshot(t)).toEqual(before);
    }
  });

  it('opens a logged dose as available', async () => {
    const t = await setupInbox();
    const { occ, prescription } = await t.firedDose();
    await t.dosesAt(plus(DOSE_FIRES, 2)).log({ doseId: occ.dose_occurrence_id!, status: 'TAKEN' });

    const opened = await t.inboxAt(plus(DOSE_FIRES, 3)).open(occ.id);
    expect(opened.source).toEqual({
      available: true,
      kind: 'PRESCRIPTION',
      petId: t.pet.id,
      recordId: prescription.id,
      doseOccurrenceId: occ.dose_occurrence_id,
    });
    expect(opened.item).toMatchObject({ kind: 'PRESCRIPTION', title: 'Apoquel 16 mg' });
  });

  it("answers unavailable for unknown, malformed, another owner's or an archived pet's IDs", async () => {
    const t = await setupInbox();
    const { occ } = await t.firedCustom();
    const stranger = await t.addStrangerItem();
    await t.sql('UPDATE pets SET archived_at = ? WHERE id = ?', [plus(CUSTOM_FIRES, 2), t.pet.id]);
    const changes = await t.db.read((c) => c.all('SELECT * FROM change_log'));
    const rows = await t.db.read((c) => c.all('SELECT * FROM reminder_occurrences ORDER BY id'));

    const inbox = t.inboxAt(plus(CUSTOM_FIRES, 5));
    for (const id of ['01900000-0000-7000-8000-0000000000ff', 'nope', '', stranger, occ.id]) {
      expect(await inbox.open(id)).toEqual(UNAVAILABLE);
    }
    expect(await t.db.read((c) => c.all('SELECT * FROM change_log'))).toEqual(changes);
    expect(await t.db.read((c) => c.all('SELECT * FROM reminder_occurrences ORDER BY id'))).toEqual(
      rows,
    );
  });

  it('never writes titles to the change log', async () => {
    const t = await setupInbox();
    const vaccine = await t.addVaccine();
    const custom = await t.addCustom({ title: 'Buy food' });
    const dose = await t.addDose();
    await t.pass(plus(DOSE_FIRES, 1));
    const inbox = t.inboxAt(plus(DOSE_FIRES, 2));
    for (const added of [vaccine, custom, dose]) {
      const opened = await inbox.open((await added.row()).id);
      expect(opened.item!.readAt).toBe(plus(DOSE_FIRES, 2));
    }

    const reads = await t.occurrenceChanges();
    expect(reads).toHaveLength(3);
    expect(new Set(reads.map((r) => `${r.action} ${r.fields}`))).toEqual(
      new Set(['reminder_occurrence.read ["readAt"]']),
    );
    const log = JSON.stringify(await t.db.read((c) => c.all('SELECT * FROM change_log')));
    for (const title of ['Buy food', 'Rabies', 'Apoquel', 'Mochi']) {
      expect(log).not.toContain(title);
    }
  });
});

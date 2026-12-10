import { beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import type { SqlConnection, SqlValue } from '../sql';
import { openNodeConnection } from '../testing/node-sqlite';
import { MIGRATIONS, migrate } from './index';

const OWNER = '01900000-0000-7000-8000-000000000001';
const PET = '01900000-0000-7000-8000-000000000002';
const OTHER_PET = '01900000-0000-7000-8000-000000000003';
const OLD_EVENT = '01900000-0000-7000-8000-000000000010';
const NOW = '2026-12-09T00:00:00.000Z';

let conn: SqlConnection;
let next = 0x100;
const newId = () => `01900000-0000-7000-8000-${(next++).toString(16).padStart(12, '0')}`;

function insert(table: string, row: Record<string, SqlValue>) {
  const keys = Object.keys(row);
  return conn.run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]!),
  );
}

const parent = (id: string, kind: string, petId = PET, ownerId = OWNER) =>
  insert('care_records', {
    id,
    owner_id: ownerId,
    pet_id: petId,
    kind,
    occurrence_date: '2026-12-08',
    created_at: NOW,
    updated_at: NOW,
  });

/** A visit in `status` for `petId`, with its parent; returns its ID. */
async function addVisit(status = 'COMPLETED', petId = PET, ownerId = OWNER): Promise<string> {
  const id = newId();
  await parent(id, 'APPOINTMENT', petId, ownerId);
  const outcome = status === 'COMPLETED' || status === 'MISSED';
  await insert('appointments', {
    record_id: id,
    owner_id: ownerId,
    pet_id: petId,
    title: 'Checkup',
    provider_name: 'Harbor Vet',
    starts_at_utc: '2026-12-08T09:00:00.000Z',
    ends_at_utc: '2026-12-08T09:30:00.000Z',
    time_zone: 'UTC',
    status,
    cancel_reason: status === 'CANCELED' ? 'Moved' : null,
    outcome_recorded_at: outcome ? NOW : null,
    outcome_actor_id: outcome ? ownerId : null,
  });
  return id;
}

/** A medical event (with its parent) for `PET`, optionally linked; returns its ID. */
async function addEvent(cols: Record<string, SqlValue> = {}, id = newId()): Promise<string> {
  await parent(id, 'MEDICAL');
  await insert('medical_events', {
    record_id: id,
    owner_id: OWNER,
    pet_id: PET,
    event_type: 'VISIT',
    title: 'Notes',
    ...cols,
  });
  return id;
}

// A phone on version 12 with one medical event, then migrated to the latest.
beforeEach(async () => {
  conn = openNodeConnection();
  for (const m of MIGRATIONS.filter((m) => m.version <= 12)) {
    await conn.exec(m.sql);
    await conn.exec(`PRAGMA user_version = ${m.version}`);
  }
  // One owner per phone (owners_single); another owner's visit is covered by the repository tests.
  await insert('owners', { id: OWNER, created_at: NOW, updated_at: NOW });
  for (const id of [PET, OTHER_PET]) {
    await insert('pets', {
      id,
      owner_id: OWNER,
      name: 'Rex',
      species: 'DOG',
      created_at: NOW,
      updated_at: NOW,
    });
  }
  await parent(OLD_EVENT, 'MEDICAL');
  await insert('medical_events', {
    record_id: OLD_EVENT,
    owner_id: OWNER,
    pet_id: PET,
    event_type: 'DIAGNOSIS',
    title: 'Ear infection',
    notes: 'Drops twice a day',
    provider_name: 'Harbor Vet',
  });
  await migrate(createDatabase(conn));
});

describe('medical_events.appointment_id (0013)', () => {
  it('keeps existing medical events, unlinked', async () => {
    expect(await conn.get('SELECT * FROM medical_events WHERE record_id = ?', [OLD_EVENT])).toEqual(
      {
        record_id: OLD_EVENT,
        owner_id: OWNER,
        pet_id: PET,
        kind: 'MEDICAL',
        event_type: 'DIAGNOSIS',
        title: 'Ear infection',
        notes: 'Drops twice a day',
        provider_name: 'Harbor Vet',
        appointment_id: null,
      },
    );
    await expect(addEvent({ title: '   ' })).rejects.toThrow(/CHECK/);
    await expect(addEvent({ event_type: 'SURGERY' })).rejects.toThrow(/CHECK/);
  });

  it('indexes links by the foreign key columns', async () => {
    const columns = await conn.all<{ name: string }>(
      "SELECT name FROM pragma_index_info('medical_events_owner_appointment') ORDER BY seqno",
    );
    expect(columns.map((c) => c.name)).toEqual(['owner_id', 'pet_id', 'appointment_id']);
  });

  it('links a medical event to a completed visit of the same pet', async () => {
    const visit = await addVisit('COMPLETED');
    const event = await addEvent({ appointment_id: visit });
    expect(
      await conn.get('SELECT appointment_id FROM medical_events WHERE record_id = ?', [event]),
    ).toEqual({ appointment_id: visit });
  });

  it('refuses a visit that is not completed', async () => {
    for (const status of ['PLANNED', 'CANCELED', 'MISSED']) {
      const visit = await addVisit(status);
      await expect(addEvent({ appointment_id: visit })).rejects.toThrow(/completed/i);
    }
  });

  it("refuses another pet's and an unknown visit", async () => {
    const otherPet = await addVisit('COMPLETED', OTHER_PET);
    await expect(addEvent({ appointment_id: otherPet })).rejects.toThrow(/FOREIGN KEY/);
    await expect(addEvent({ appointment_id: newId() })).rejects.toThrow(/completed|FOREIGN KEY/i);
  });

  it('refuses changing a link, allows other edits', async () => {
    const visit = await addVisit('COMPLETED');
    const another = await addVisit('COMPLETED');
    const event = await addEvent({ appointment_id: visit });
    await expect(
      conn.run('UPDATE medical_events SET appointment_id = ? WHERE record_id = ?', [
        another,
        event,
      ]),
    ).rejects.toThrow(/can't change/);
    await expect(
      conn.run('UPDATE medical_events SET appointment_id = NULL WHERE record_id = ?', [event]),
    ).rejects.toThrow(/can't change/);
    await expect(
      conn.run('UPDATE medical_events SET appointment_id = ? WHERE record_id = ?', [
        visit,
        OLD_EVENT,
      ]),
    ).rejects.toThrow(/can't change/);
    await conn.run('UPDATE medical_events SET title = ? WHERE record_id = ?', ['Recheck', event]);
    expect(
      await conn.get('SELECT title, appointment_id FROM medical_events WHERE record_id = ?', [
        event,
      ]),
    ).toEqual({ title: 'Recheck', appointment_id: visit });
  });
});

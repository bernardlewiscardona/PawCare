// Tests only: app code never imports this file.
import { createUuidV7, localParts } from '@pawcare/core';
import { insertCareRecord } from '../care-records/care-record';
import type { Database } from '../database';
import type { AppointmentStatus } from '../types';

const newId = createUuidV7((n) => crypto.getRandomValues(new Uint8Array(n)));
const HOUR = 3_600_000;

/**
 * Tests only: writes an appointment straight to the database, in any status and at any time
 * (past starts included), with its `care_records` parent. Returns the record ID.
 */
export async function seedAppointment(
  db: Database,
  ownerId: string,
  row: {
    petId: string;
    startsAt: string;
    timeZone?: string;
    status?: AppointmentStatus;
    title?: string;
    providerName?: string;
    location?: string | null;
    durationMinutes?: number;
    cancelReason?: string | null;
    outcomeRecordedAt?: string;
  },
): Promise<string> {
  const id = newId();
  const timeZone = row.timeZone ?? 'UTC';
  const status = row.status ?? 'PLANNED';
  const start = Date.parse(row.startsAt);
  const endsAt = new Date(start + (row.durationMinutes ?? 30) * 60_000).toISOString();
  const outcome = status === 'COMPLETED' || status === 'MISSED';
  const outcomeRecordedAt = outcome
    ? (row.outcomeRecordedAt ?? new Date(start + HOUR).toISOString())
    : null;
  const cancelReason = status === 'CANCELED' ? (row.cancelReason ?? 'Clinic closed') : null;
  await db.write(['care_records', 'appointments'], async (c) => {
    await insertCareRecord(c, {
      id,
      ownerId,
      petId: row.petId,
      kind: 'APPOINTMENT',
      occurrenceDate: localParts(row.startsAt, timeZone).date,
      at: '2026-11-24T00:00:00.000Z',
    });
    await c.run(
      `INSERT INTO appointments (record_id, owner_id, pet_id, title, provider_name, location, starts_at_utc, ends_at_utc, time_zone, status, cancel_reason, outcome_recorded_at, outcome_actor_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        ownerId,
        row.petId,
        row.title ?? 'Checkup',
        row.providerName ?? 'Harbor Vet',
        row.location ?? null,
        row.startsAt,
        endsAt,
        timeZone,
        status,
        cancelReason,
        outcomeRecordedAt,
        outcome ? ownerId : null,
      ],
    );
  });
  return id;
}

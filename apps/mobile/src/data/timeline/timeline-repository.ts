import { PAGE_LIMIT, localDate } from '@pawcare/core';
import { readAppointments } from '../appointments/appointment-repository';
import { ownerToday, readOwnedPetId } from '../care-records/care-record';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { notFound } from '../errors';
import { readMedicalEvents } from '../medical/medical-repository';
import { badCursor } from '../paging';
import { readPrescriptions } from '../prescriptions/prescription-repository';
import type { TimelineEntry, TimelineKind, TimelinePage, TimelineQuery } from '../types';
import { readVaccinations } from '../vaccines/vaccine-repository';
import { parseTimelineQuery } from './timeline-input';

export interface TimelineRepository {
  /**
   * MR-03: a pet's health history (medical events, vaccines given, started prescriptions and,
   * from MR-03-AP, Completed visits), newest date first; within a date, visits by start instant
   * (latest first) before the date-only records; then newest-entered first. Each record once with
   * the record itself. Derived on each call, never stored. A prescription is listed from its start
   * date in its own zone; a visit only once Completed (never Planned, Missed or Canceled); voided
   * records only with `includeVoided`. The pet may be archived; a malformed, unknown or another owner's
   * `petId` is `NOT_FOUND`. A `cursor` that names no record of this pet is `VALIDATION_FAILED`.
   */
  list(query: TimelineQuery): Promise<TimelinePage>;
}

/**
 * The middle sort key: a visit's start instant, `''` for date-only records. `''` sorts below every
 * ISO instant, so within a date the visits come first (latest start first) and the date-only
 * records follow, and the row comparison of the cursor never meets NULL.
 */
const START_KEY = "COALESCE(a.starts_at_utc, '')";

interface Position {
  occurrence_date: string;
  start_key: string;
  id: string;
}

interface PageRow {
  id: string;
  kind: TimelineKind;
  occurrence_date: string;
}

export function createTimelineRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): TimelineRepository {
  return {
    async list(rawQuery) {
      const query = parseTimelineQuery(rawQuery);
      const limit = query.limit ?? PAGE_LIMIT.default;
      return db.read(async (c) => {
        const petId = await readOwnedPetId(c, ownerId, query.petId);
        if (petId === undefined) throw notFound();

        let after: Position | undefined;
        if (query.cursor !== undefined) {
          after = await c.get<Position>(
            `SELECT r.occurrence_date, ${START_KEY} AS start_key, r.id
             FROM care_records r
             LEFT JOIN appointments a ON a.owner_id = r.owner_id AND a.record_id = r.id
             WHERE r.owner_id = ? AND r.pet_id = ? AND r.id = ?
               AND r.kind IN ('MEDICAL', 'VACCINE', 'PRESCRIPTION', 'APPOINTMENT')`,
            [ownerId, petId, query.cursor],
          );
          if (!after) throw badCursor();
        }

        // "Today" in each zone the pet's prescriptions use, from one clock reading: a prescription
        // is history once its start date has arrived there (the same date its lifecycle uses).
        const now = deps.now();
        const zones = await c.all<{ time_zone: string }>(
          'SELECT DISTINCT time_zone FROM prescriptions WHERE owner_id = ? AND pet_id = ?',
          [ownerId, petId],
        );
        const todayByZone = JSON.stringify(
          Object.fromEntries(zones.map(({ time_zone }) => [time_zone, localDate(time_zone, now)])),
        );

        const rows = await c.all<PageRow>(
          `SELECT r.id, r.kind, r.occurrence_date
           FROM care_records r
           LEFT JOIN prescriptions p ON p.owner_id = r.owner_id AND p.record_id = r.id
           LEFT JOIN appointments a ON a.owner_id = r.owner_id AND a.record_id = r.id
           WHERE r.owner_id = ? AND r.pet_id = ?
             AND r.kind IN ('MEDICAL', 'VACCINE', 'PRESCRIPTION', 'APPOINTMENT')
             AND (r.kind <> 'APPOINTMENT' OR a.status = 'COMPLETED')
             AND (? IS NULL OR r.kind = ?)
             AND (? = 1 OR r.status = 'ACTIVE')
             AND (? IS NULL OR r.occurrence_date >= ?)
             AND (? IS NULL OR r.occurrence_date <= ?)
             AND (r.kind <> 'PRESCRIPTION'
               OR r.occurrence_date <= (SELECT value FROM json_each(?) WHERE key = p.time_zone))
             AND (? IS NULL OR (r.occurrence_date, ${START_KEY}, r.id) < (?, ?, ?))
           ORDER BY r.occurrence_date DESC, ${START_KEY} DESC, r.id DESC
           LIMIT ?`,
          [
            ownerId,
            petId,
            query.kind ?? null,
            query.kind ?? null,
            query.includeVoided ? 1 : 0,
            query.from ?? null,
            query.from ?? null,
            query.to ?? null,
            query.to ?? null,
            todayByZone,
            after?.id ?? null,
            after?.occurrence_date ?? null,
            after?.start_key ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);

        const idsOf = (kind: TimelineKind) => page.filter((r) => r.kind === kind).map((r) => r.id);
        const vaccineIds = idsOf('VACCINE');
        const medical = await readMedicalEvents(c, ownerId, idsOf('MEDICAL'));
        const vaccines = await readVaccinations(
          c,
          ownerId,
          vaccineIds,
          vaccineIds.length > 0 ? await ownerToday(c, ownerId, deps) : '',
        );
        const prescriptions = await readPrescriptions(c, ownerId, idsOf('PRESCRIPTION'), now);
        const appointments = await readAppointments(c, ownerId, idsOf('APPOINTMENT'));

        // Read in the same transaction as the page, so every ID has its record.
        const data = page.map((row): TimelineEntry => {
          const entry = { id: row.id, petId, date: row.occurrence_date };
          switch (row.kind) {
            case 'MEDICAL': {
              const record = medical.get(row.id)!;
              return { kind: 'MEDICAL', ...entry, title: record.title, record };
            }
            case 'VACCINE': {
              const record = vaccines.get(row.id)!;
              return { kind: 'VACCINE', ...entry, title: record.vaccineName, record };
            }
            case 'PRESCRIPTION': {
              const record = prescriptions.get(row.id)!;
              return { kind: 'PRESCRIPTION', ...entry, title: record.medicationName, record };
            }
            case 'APPOINTMENT': {
              const record = appointments.get(row.id)!;
              return { kind: 'APPOINTMENT', ...entry, title: record.title, record };
            }
          }
        });
        return { data, nextCursor: rows.length > limit ? page[page.length - 1].id : null };
      });
    },
  };
}

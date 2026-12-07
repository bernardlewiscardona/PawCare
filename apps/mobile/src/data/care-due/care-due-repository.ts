import {
  addDays,
  CARE_DUE_WINDOW_DAYS,
  isDoseOverdue,
  localClockTime,
  localDate,
  nextLocalMidnight,
  prescriptionLifecycle,
  vaccineDueGroup,
  type CareDueGroup,
} from '@pawcare/core';
import { readOwnedPetId } from '../care-records/care-record';
import type { Database } from '../database';
import type { DataDeps } from '../deps';
import { notFound } from '../errors';
import { badCursor, parsePageQuery } from '../paging';
import type { CareDueItem, CareDuePage } from '../types';
import { parseCareDueQuery } from './care-due-input';

export interface CareDueRepository {
  /**
   * What needs attention now: open vaccine due dates (overdue, today, or within 30 days), each
   * prescription's overdue doses as one row, and today's later doses. Overdue first, then today,
   * then upcoming. Derived from the clock on each call, never stored. Archived pets never appear.
   * `petId` narrows to one pet (unknown or another owner's → `NOT_FOUND`; this owner's archived
   * pet → an empty page). A `cursor` that is no longer listed → `VALIDATION_FAILED` on `cursor`.
   */
  list(query?: { petId?: string; limit?: number; cursor?: string }): Promise<CareDuePage>;
}

interface DueRow {
  id: string;
  pet_id: string;
  pet_name: string;
  vaccination_id: string;
  vaccine_name: string;
  due_on: string;
}

interface DoseRow {
  id: string;
  prescription_id: string;
  pet_id: string;
  pet_name: string;
  medication_name: string;
  time_zone: string;
  starts_on: string;
  ends_on: string | null;
  stopped_at: string | null;
  scheduled_at_utc: string;
}

const GROUP_RANK: Record<CareDueGroup, number> = { OVERDUE: 0, TODAY: 1, UPCOMING: 2 };
const KIND_RANK: Record<CareDueItem['kind'], number> = {
  VACCINE_DUE: 0,
  OVERDUE_DOSES: 1,
  DOSE: 2,
};

interface Sortable {
  item: CareDueItem;
  date: string;
  time: string;
}

function compare(a: Sortable, b: Sortable): number {
  return (
    GROUP_RANK[a.item.group] - GROUP_RANK[b.item.group] ||
    (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) ||
    (a.time < b.time ? -1 : a.time > b.time ? 1 : 0) ||
    KIND_RANK[a.item.kind] - KIND_RANK[b.item.kind] ||
    (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0)
  );
}

export function createCareDueRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): CareDueRepository {
  return {
    async list(rawQuery = {}) {
      const query = parseCareDueQuery(rawQuery);
      const { limit, cursor } = parsePageQuery(query);
      const now = deps.now();
      return db.read(async (c) => {
        let petId: string | undefined;
        if (query.petId !== undefined) {
          petId = await readOwnedPetId(c, ownerId, query.petId);
          if (petId === undefined) throw notFound();
        }
        // One instant for the whole list: the vaccine "today" comes from the same `now` as the doses.
        const owner = await c.get<{ time_zone: string }>(
          'SELECT time_zone FROM owners WHERE id = ?',
          [ownerId],
        );
        const today = localDate(owner!.time_zone, now);
        const rows: Sortable[] = [];

        const dueRows = await c.all<DueRow>(
          `SELECT d.id, d.pet_id, pet.name AS pet_name, d.vaccination_id, v.vaccine_name, d.due_on
           FROM vaccine_due_items d
           JOIN vaccinations v ON v.owner_id = d.owner_id AND v.record_id = d.vaccination_id
           JOIN care_records r ON r.owner_id = v.owner_id AND r.id = v.record_id
           JOIN pets pet ON pet.owner_id = r.owner_id AND pet.id = r.pet_id
           WHERE d.owner_id = ? AND d.fulfilled_by_vaccination_id IS NULL
             AND r.status = 'ACTIVE' AND pet.archived_at IS NULL
             AND d.due_on <= ?
             AND (? IS NULL OR d.pet_id = ?)`,
          [ownerId, addDays(today, CARE_DUE_WINDOW_DAYS), petId ?? null, petId ?? null],
        );
        for (const row of dueRows) {
          const group = vaccineDueGroup(row.due_on, today);
          if (group === null) continue;
          rows.push({
            date: row.due_on,
            time: '00:00',
            item: {
              kind: 'VACCINE_DUE',
              id: row.id,
              group,
              petId: row.pet_id,
              petName: row.pet_name,
              vaccinationId: row.vaccination_id,
              vaccineName: row.vaccine_name,
              dueOn: row.due_on,
            },
          });
        }

        // Every unlogged, valid dose of an active FIXED_DAILY prescription up to a coarse bound
        // (26 h covers the end of the local day in any zone); the per-prescription zone rules
        // (today, lifecycle) run below, once per zone.
        const doseRows = await c.all<DoseRow>(
          `SELECT o.id, o.prescription_id, r.pet_id, pet.name AS pet_name,
                  p.medication_name, p.time_zone, p.starts_on, p.ends_on, p.stopped_at,
                  o.scheduled_at_utc
           FROM dose_occurrences o
           JOIN prescriptions p ON p.owner_id = o.owner_id AND p.record_id = o.prescription_id
           JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
           JOIN pets pet ON pet.owner_id = r.owner_id AND pet.id = r.pet_id
           WHERE o.owner_id = ? AND o.invalidated_at IS NULL
             AND p.schedule_mode = 'FIXED_DAILY' AND p.stopped_at IS NULL
             AND o.scheduled_at_utc < ?
             AND r.status = 'ACTIVE' AND pet.archived_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM dose_logs l
               WHERE l.owner_id = o.owner_id AND l.dose_occurrence_id = o.id)
             AND (? IS NULL OR r.pet_id = ?)
           ORDER BY o.scheduled_at_utc, o.id`,
          [
            ownerId,
            new Date(now.getTime() + 26 * 3_600_000).toISOString(),
            petId ?? null,
            petId ?? null,
          ],
        );
        const rxToday = new Map<string, string>();
        const rxMidnight = new Map<string, string>();
        const overdue = new Map<string, Extract<CareDueItem, { kind: 'OVERDUE_DOSES' }>>();
        for (const row of doseRows) {
          let rxLocalToday = rxToday.get(row.time_zone);
          if (rxLocalToday === undefined) {
            rxLocalToday = localDate(row.time_zone, now);
            rxToday.set(row.time_zone, rxLocalToday);
            rxMidnight.set(row.time_zone, nextLocalMidnight(row.time_zone, now));
          }
          const lifecycle = prescriptionLifecycle(
            { startsOn: row.starts_on, endsOn: row.ends_on, stoppedAt: row.stopped_at },
            rxLocalToday,
          );
          if (lifecycle !== 'ACTIVE') continue;
          if (isDoseOverdue(row.scheduled_at_utc, now)) {
            const existing = overdue.get(row.prescription_id);
            if (existing) existing.count += 1;
            else {
              // Rows come oldest first, so the first dose seen is the oldest.
              overdue.set(row.prescription_id, {
                kind: 'OVERDUE_DOSES',
                id: row.prescription_id,
                group: 'OVERDUE',
                petId: row.pet_id,
                petName: row.pet_name,
                prescriptionId: row.prescription_id,
                medicationName: row.medication_name,
                count: 1,
                oldestScheduledAt: row.scheduled_at_utc,
                timeZone: row.time_zone,
              });
            }
          } else if (row.scheduled_at_utc < rxMidnight.get(row.time_zone)!) {
            // Not overdue and before the zone's next midnight: a dose later today.
            rows.push({
              date: rxLocalToday,
              time: localClockTime(row.time_zone, new Date(row.scheduled_at_utc)),
              item: {
                kind: 'DOSE',
                id: row.id,
                group: 'TODAY',
                petId: row.pet_id,
                petName: row.pet_name,
                prescriptionId: row.prescription_id,
                medicationName: row.medication_name,
                scheduledAt: row.scheduled_at_utc,
                timeZone: row.time_zone,
              },
            });
          }
        }
        for (const item of overdue.values()) {
          const oldest = new Date(item.oldestScheduledAt);
          rows.push({
            item,
            date: localDate(item.timeZone, oldest),
            time: localClockTime(item.timeZone, oldest),
          });
        }

        rows.sort(compare);
        let start = 0;
        if (cursor !== undefined) {
          const index = rows.findIndex((r) => r.item.id === cursor);
          if (index < 0) throw badCursor();
          start = index + 1;
        }
        const page = rows.slice(start, start + limit).map((r) => r.item);
        return {
          data: page,
          nextCursor: start + limit < rows.length ? page[page.length - 1]!.id : null,
        };
      });
    },
  };
}

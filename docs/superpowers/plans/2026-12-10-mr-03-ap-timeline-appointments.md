# MR-03-AP Appointment Entries in the Health Timeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `timeline.list` lists each Completed visit once as an `APPOINTMENT` entry, ordered by
local date, then start instant (visits before date-only entries of their date), then ID.

**Architecture:** Widen MR-03's one keyset query over `care_records`: include `APPOINTMENT`
records whose visit is `COMPLETED`, left-join `appointments` for `starts_at_utc`, and make
`COALESCE(a.starts_at_utc, '')` the middle sort and cursor key. Full visits are read with a new
batch reader beside the other kinds'. No migration, no `@pawcare/core` change.

**Tech Stack:** TypeScript, SQLite (expo-sqlite / in-memory test driver), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-mr-03-ap-timeline-appointments-design.md` (approved
10 Dec 2026); story `docs/spec/epics/MR.md` (MR-03) and `docs/spec/epics/AP.md` (AP-05 AC3).

## Global Constraints

- Only `COMPLETED` visits are listed; Planned, Missed and Canceled never, `includeVoided` included.
- Entry: `{ kind: 'APPOINTMENT'; id; petId; date; title; record: Appointment }`; `date` =
  `care_records.occurrence_date` (local start date in the visit's zone); `title` = visit title;
  `record` exactly what `appointments.get` returns. No linked-event IDs, no time field.
- Order: `occurrence_date` DESC, then `COALESCE(a.starts_at_utc, '')` DESC, then `id` DESC.
- Unknown kind message, exact: `Choose Medical, Vaccine, Prescription or Visit.`
- Cursor: any of the four kinds, any status, same owner and pet; otherwise `VALIDATION_FAILED`
  on `cursor` (`badCursor()`).
- Commits: `MR-03-AP: <imperative summary>`, repo git identity, no Claude trailers.
- Run mobile tests from `apps/mobile` with `pnpm exec vitest run <pattern>`.

## Review Focus

1. A visit rescheduled before it happened, then Completed: the entry's date is the new local date
   (AP-03 keeps `occurrence_date` in step) — Task 1 test "uses the rescheduled date".
2. A page boundary between a timed visit and a newer-ID date-only entry of the same date: a
   two-key cursor would skip or repeat — Task 2 walk test with date-only entries created after
   the visits.
3. A cursor naming a visit that isn't listed (Missed, or Completed but filtered out by `kind`):
   continues after its place, no error — Task 2 test "accepts any visit of this pet as a cursor".
4. A visit Completed after page 1 was read, dated above the cursor: page 2 neither repeats nor
   shows it — Task 2 test "a visit completed after page 1 doesn't shift page 2".
5. Prescriptions' per-zone start filter still holds with the extra join (a non-prescription row
   has `p.time_zone` NULL) — existing MR-03 tests stay green; Task 1 runs the whole timeline
   folder.

---

### Task 1: Completed visits on the timeline

**Files:**

- Modify: `apps/mobile/src/data/types.ts` (`TimelineKind`, `TimelineEntry` and its doc comment)
- Modify: `apps/mobile/src/data/timeline/timeline-input.ts` (`KINDS`, `KIND_MESSAGE`)
- Modify: `apps/mobile/src/data/timeline/timeline-input.test.ts:43` (`'APPOINTMENT'` is now valid)
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts` (batch reader)
- Modify: `apps/mobile/src/data/timeline/timeline-repository.ts`
- Create: `apps/mobile/src/data/timeline/timeline-appointment.test.ts`

**Interfaces:**

- Consumes: `seedAppointment(db, ownerId, { petId, startsAt, timeZone?, status?, title? })` from
  `appointments/appointment-test-setup.ts` (returns the record ID); `data.medical.create(... ,
  appointmentId)` and `data.medical.void({ id, version, reason })`; `data.appointments.get(id)`.
- Produces:
  `export async function readAppointments(c: SqlConnection, ownerId: string, ids: string[]): Promise<Map<string, Appointment>>`
  in `appointment-repository.ts` (empty `ids` → empty map, no query). Extract the select's
  columns/FROM/JOIN from `SELECT_APPOINTMENT` so both the single and batch reads share it and
  `toAppointment`.
  `TimelineKind = 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION' | 'APPOINTMENT'`.

Test file setup: copy the MR-03 test's clock (`NOW = '2026-12-07T02:00:00.000Z'`, owner zone
Manila) and helpers you need (`list`, `titles`, `walk`, `failure`, `sql`); seed visits in the past
with `seedAppointment(data.db, data.ownerId, …)`.

- [ ] **Step 1: Write the failing tests** in `timeline-appointment.test.ts`, `describe('timeline.list — Completed visits (MR-03-AP)')`:
  - `lists a Completed visit once with the visit as its record`: seed COMPLETED `'Dental check'`
    at `2026-12-05T01:00:00.000Z`, zone `Asia/Manila`; `list()` data equals
    `[{ kind: 'APPOINTMENT', id, petId: pet.id, date: '2026-12-05', title: 'Dental check', record: await data.appointments.get(id) }]`.
  - `leaves out Planned, Missed and Canceled visits, also with includeVoided`: seed PLANNED past
    (`2026-12-05T01:00Z`), PLANNED future (`2026-12-20T01:00Z`), MISSED, CANCELED; `titles()` and
    `titles({ includeVoided: true })` are both `[]`.
  - `keeps a linked medical event as its own entry`: COMPLETED visit `'Dental check'` on
    2026-12-05 plus `medical.create({ petId, eventType: 'DIAGNOSIS', title: 'Gingivitis', occurrenceDate: '2026-12-05', appointmentId })`;
    data has exactly one `APPOINTMENT` entry and one `MEDICAL` entry whose
    `record.appointmentId` is the visit's ID; after `medical.void(...)` the list is only the visit.
  - `filters by kind`: with a visit, a medical event, a vaccine: `kind: 'APPOINTMENT'` lists only
    the visit; `kind: 'MEDICAL'` / `'VACCINE'` / `'PRESCRIPTION'` lists no visit.
  - `uses the visit's local date for the range`: COMPLETED at `2026-12-05T04:00:00.000Z`, zone
    `America/Los_Angeles` (20:00 on 4 Dec there); entry `date` is `'2026-12-04'`; present with
    `to: '2026-12-04'`, absent with `from: '2026-12-05'`.
  - `uses the rescheduled date` (Review Focus 1): at `NOW`, `data.appointments.create({ petId, title: 'Dental check', providerName: 'Harbor Vet', startDate: '2026-12-10', startTime: '09:00', timeZone: 'Asia/Manila', durationMinutes: 30 })`,
    then `data.appointments.update({ id, version, startDate: '2026-12-12' })`; then
    `createAppointmentRepository(data.db, { ...data.deps, now: () => new Date('2026-12-13T00:00:00.000Z') }, data.ownerId).recordOutcome({ id, version, outcome: 'COMPLETED' })`;
    `at('2026-12-13T00:00:00.000Z').list({ petId })` has the visit with `date: '2026-12-12'`.
  - `lists only this pet's visits, archived pet included`: another pet's COMPLETED visit is
    absent; after `UPDATE pets SET archived_at = …` on `pet`, its visit is still listed.
  - `writes nothing`: `change_log` row count is unchanged by `list()`.
  - In `timeline-input.test.ts`: remove `'APPOINTMENT'` from the rejected list, add
    `it('accepts kind APPOINTMENT')` expecting no error, and assert
    `KIND_MESSAGE === 'Choose Medical, Vaccine, Prescription or Visit.'`.

- [ ] **Step 2: Run them to see them fail**

  Run: `cd apps/mobile && pnpm exec vitest run src/data/timeline`
  Expected: FAIL — visits are absent (empty data) and `kind: 'APPOINTMENT'` is `VALIDATION_FAILED`.

- [ ] **Step 3: Implement**
  - `types.ts`: add `'APPOINTMENT'` to `TimelineKind`; add the `APPOINTMENT` union member with
    `record: Appointment`; the doc comment links `appointments.get` and says visits are Completed
    only and carry their start in `record`.
  - `timeline-input.ts`: `KINDS` gains `'APPOINTMENT'`; `KIND_MESSAGE` is the exact copy above.
  - `appointment-repository.ts`: `readAppointments` per Interfaces.
  - `timeline-repository.ts`: the kind lists (`IN (…)` in the page query and in the cursor lookup)
    gain `'APPOINTMENT'`; `LEFT JOIN appointments a ON a.owner_id = r.owner_id AND a.record_id = r.id`;
    `AND (r.kind <> 'APPOINTMENT' OR a.status = 'COMPLETED')`; read visits with
    `readAppointments` and map to `{ kind: 'APPOINTMENT', ...entry, title: record.title, record }`.
    Keep the existing `(occurrence_date, id)` order in this task. Update the interface doc
    comment to name Completed visits.

- [ ] **Step 4: Run them to see them pass**

  Run: `cd apps/mobile && pnpm exec vitest run src/data/timeline src/data/appointments`
  Expected: PASS, MR-03's existing timeline tests included.

- [ ] **Step 5: Typecheck and commit**

  Run: `pnpm --filter mobile typecheck` — Expected: no errors.

  ```bash
  git add apps/mobile/src/data/types.ts apps/mobile/src/data/timeline apps/mobile/src/data/appointments/appointment-repository.ts
  git commit -m "MR-03-AP: List Completed visits on the health timeline"
  ```

### Task 2: Order by start time within a date, and page by it

**Files:**

- Modify: `apps/mobile/src/data/timeline/timeline-repository.ts`
- Modify: `apps/mobile/src/data/timeline/timeline-appointment.test.ts`
- Modify: `apps/mobile/AGENTS.md:60` (the `timeline.list` bullet) and `:73` (last sentence of
  the `recordOutcome` bullet: the timeline item is now listed)
- Modify: `docs/decisions.md` (new 10 Dec 2026 entry), `docs/backlog.csv` (MR-03-AP → In Review)

**Interfaces:**

- Consumes: Task 1's query and `readAppointments`.
- Produces: final order and cursor; nothing new exported.

- [ ] **Step 1: Write the failing tests** (`describe('order and paging')`):
  - `orders visits before date-only entries of their date, latest start first`: seed COMPLETED
    `'Morning visit'` at `2026-12-05T01:00Z` (Manila 09:00) and `'Afternoon visit'` at
    `2026-12-05T07:00Z` (Manila 15:00), then wait 2 ms and create medical `'Note A'` then
    `'Note B'` on 2026-12-05, and medical `'Later day'` on 2026-12-06; `titles()` is
    `['Later day', 'Afternoon visit', 'Morning visit', 'Note B', 'Note A']`.
  - `orders visits in different zones by their real start`: COMPLETED `'Manila 09:00'` at
    `2026-12-05T01:00Z` zone `Asia/Manila` and `'LA 08:00'` at `2026-12-05T16:00Z` zone
    `America/Los_Angeles` (both local 5 Dec); `titles({ kind: 'APPOINTMENT' })` is
    `['LA 08:00', 'Manila 09:00']`.
  - `walks every page once, in order` (Review Focus 2): the five-entry fixture above;
    `(await walk(1)).map(e => e.title)` and `walk(2)` both equal the full `titles()` list.
  - `accepts any visit of this pet as a cursor` (Review Focus 3): fixture above plus a MISSED
    visit at `2026-12-05T04:00Z`; `list({ cursor: missedId })` titles are
    `['Morning visit', 'Note B', 'Note A']`; `list({ kind: 'MEDICAL', cursor: afternoonId })`
    titles are `['Note B', 'Note A']`.
  - `a visit completed after page 1 doesn't shift page 2` (Review Focus 4): fixture above plus a
    PLANNED past visit `'Late visit'` at `2026-12-06T10:00Z` (not listed yet); page 1 with
    `limit: 2` is `['Later day', 'Afternoon visit']`; then
    `UPDATE appointments SET status = 'COMPLETED', outcome_recorded_at = ?, outcome_actor_id = ?`
    for it; page 2 from page 1's cursor is `['Morning visit', 'Note B']`.
  - `refuses another pet's visit as a cursor`: `failure(list({ cursor: otherPetVisitId }))` has
    code `VALIDATION_FAILED` and a `cursor` field error.

- [ ] **Step 2: Run them to see them fail**

  Run: `cd apps/mobile && pnpm exec vitest run src/data/timeline/timeline-appointment`
  Expected: FAIL — same-date entries come out by ID (notes before visits), and the walk skips or
  repeats.

- [ ] **Step 3: Implement** in `timeline-repository.ts`:
  - `ORDER BY r.occurrence_date DESC, COALESCE(a.starts_at_utc, '') DESC, r.id DESC`.
  - The cursor lookup left-joins `appointments` and returns
    `occurrence_date, COALESCE(a.starts_at_utc, '') AS start_key, id` for any of the four kinds,
    any status.
  - Keyset: `(r.occurrence_date, COALESCE(a.starts_at_utc, ''), r.id) < (?, ?, ?)`.
  - A comment says why `''`: it sorts below every ISO instant, so date-only entries follow the
    visits of their date and the row comparison never meets NULL.

- [ ] **Step 4: Run them to see them pass**

  Run: `cd apps/mobile && pnpm exec vitest run src/data/timeline`
  Expected: PASS.

- [ ] **Step 5: Docs**
  - `AGENTS.md` timeline bullet: entries include Completed visits (`kind` `APPOINTMENT`,
    `record` from `appointments.get`; never Planned, Missed or Canceled); order is date, then
    start instant with visits before date-only entries of their date, then newest-entered; a
    visit's `date` is its local start date; add `'appointments'` to the watched tables; the
    linked medical event is its own entry (mark it with `record.appointmentId`). In the
    `recordOutcome` bullet, the last sentence becomes "A Completed visit is listed on the health
    timeline (`timeline.list`, MR-03-AP)."
  - `docs/decisions.md`: a 2026-12-10 MR-03-AP entry — Completed visits only; same-date order
    option A by start instant (user's choice); no linked-event IDs or time field on the entry
    (user's choice); `''` sort key and the "Visit" message (Claude's calls).
  - `docs/backlog.csv`: MR-03-AP `In Progress` → `In Review`.

- [ ] **Step 6: Verify and commit**

  Run from the repo root:
  `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then
  `docker compose exec -T api pnpm --filter api test:e2e`.
  Expected: all pass.

  ```bash
  git add apps/mobile/src/data/timeline apps/mobile/AGENTS.md docs/decisions.md docs/backlog.csv
  git commit -m "MR-03-AP: Order same-day timeline entries by visit start and document visits"
  ```

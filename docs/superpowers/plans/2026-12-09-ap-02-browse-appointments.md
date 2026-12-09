# AP-02 Browse my appointment diary Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `appointments.list(query)` on the phone data layer, with Upcoming, Needs Update and History views, plus `cancelReason` / `outcomeRecordedAt` on every `Appointment`.

**Architecture:** A query parser (`appointment-list-input.ts`) checks the query in one `VALIDATION_FAILED`; the repository runs one owner-scoped keyset query per call inside one `db.read`, with one clock reading, joining `care_records` (local start date) and `pets` (name). No migration.

**Tech Stack:** TypeScript, SQLite (`src/data`), Vitest, `@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-09-ap-02-browse-appointments-design.md` (story: `docs/spec/epics/AP.md` AP-02)

## Global Constraints

- The API is parked: no change under `apps/api`.
- Every query filters by `owner_id`; anything the owner can't reach is `NOT_FOUND` (pets) or the shared cursor error (cursors), leaking nothing.
- Needs Update = `status = 'PLANNED' AND starts_at_utc <= now`; time passing never changes a status.
- Pages: default 20, 1–100, ID tiebreak, `nextCursor` = last ID shown or `null` (`parsePageQuery`, `badCursor` in `src/data/paging.ts`).
- Copy, verbatim: `'Choose Upcoming, Needs Update or History.'`, `'Choose Completed, Canceled or Missed.'`, and the timeline's `RANGE_MESSAGE` ("The end date can't be before the start date.").
- Commits: `AP-02: <imperative summary>`, repo git identity, no Claude trailer.
- Done means: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` (e2e via `docker compose exec -T api pnpm test:e2e`).

## Review Focus

1. A cursor whose visit changed view between two pages (time passed: Upcoming → Needs Update) still continues from its position, without error or repeats.
2. A malformed `petId` string (`'abc'`) is `NOT_FOUND`, never a crash or `VALIDATION_FAILED`.
3. History with only `from` or only `to` filters one side, inclusive.
4. Under a `petId` filter, a cursor naming another pet's visit is refused with the cursor error.
5. Two visits with the same instant in different zones (different local dates) sort by instant, then ID — not by local date.

Each has a test in Task 3.

---

### Task 1: List query parser and types

**Files:**
- Create: `apps/mobile/src/data/appointments/appointment-list-input.ts`
- Create: `apps/mobile/src/data/appointments/appointment-list-input.test.ts`
- Modify: `apps/mobile/src/data/types.ts` (after `CreateAppointmentInput`)

**Interfaces:**
- Produces (types.ts):
  ```ts
  export type AppointmentView = 'UPCOMING' | 'NEEDS_UPDATE' | 'HISTORY';
  export type AppointmentHistoryStatus = 'COMPLETED' | 'CANCELED' | 'MISSED';
  export interface AppointmentListQuery {
    view: AppointmentView;
    petId?: string;
    status?: AppointmentHistoryStatus; // HISTORY only
    from?: string; // YYYY-MM-DD, HISTORY only, inclusive, local start date
    to?: string;
    limit?: number;
    cursor?: string;
  }
  export interface AppointmentListItem extends Appointment { petName: string }
  export interface AppointmentPage { data: AppointmentListItem[]; nextCursor: string | null }
  ```
- Produces (appointment-list-input.ts): `VIEW_MESSAGE`, `HISTORY_STATUS_MESSAGE`, `parseAppointmentListQuery(input: unknown): AppointmentListQuery & { limit: number }`.
- Consumes: `asRecord`, `rejectUnknown`, `REQUIRED`, `INVALID`, `NOT_ALLOWED` (`../shape`); `parsePageQuery` (`../paging`); `RANGE_MESSAGE` (`../timeline/timeline-input`); `checkDate`, `isRuleError` (`@pawcare/core`).

- [ ] **Step 1: Write the failing tests** in `appointment-list-input.test.ts`. Assert on `fieldsOf(error)` of the thrown `DataError` (code `VALIDATION_FAILED`):
  - `{ view: 'UPCOMING' }` → returns `{ view: 'UPCOMING', limit: 20 }`.
  - `{}` → `view: [REQUIRED]`; `{ view: 'PAST' }` → `view: ['Choose Upcoming, Needs Update or History.']`.
  - `{ view: 'UPCOMING', status: 'COMPLETED', from: '2026-01-01', to: '2026-02-01' }` → `status`, `from`, `to` each `[NOT_ALLOWED]`; same for `NEEDS_UPDATE`.
  - `{ view: 'HISTORY', status: 'PLANNED' }` → `status: ['Choose Completed, Canceled or Missed.']`.
  - `{ view: 'HISTORY', from: '2026-02-30' }` → `from` holds the `checkDate` message; `{ view: 'HISTORY', from: '2026-03-02', to: '2026-03-01' }` → `to: [RANGE_MESSAGE]`; `from === to` passes.
  - `{ view: 'HISTORY', petId: 7 }` → `petId: [INVALID]`; `{ view: 'HISTORY', petId: 'abc' }` passes (repository answers `NOT_FOUND`).
  - `{ view: 'UPCOMING', limit: 0 }` → `limit: [PAGE_SIZE_MESSAGE]`; `limit: '5'` → `[INVALID]`; `cursor: 'x'` → `[CURSOR_MESSAGE]`.
  - `{ view: 'UPCOMING', extra: 1 }` → `extra: [NOT_ALLOWED]`.
  - One input with a bad `view`, a bad `limit` and an unknown key → all three fields in one error.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/appointments/appointment-list-input.test.ts`
  Expected: FAIL — cannot resolve `./appointment-list-input`.

- [ ] **Step 3: Add the types to `types.ts` and implement `parseAppointmentListQuery`** following `parseTimelineQuery` (same page and date handling; `status`/`from`/`to` with a non-HISTORY view get `NOT_ALLOWED` instead of their value checks). Allowed keys: `view, petId, status, from, to, limit, cursor`.

- [ ] **Step 4: Run to verify it passes** (same command). Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/types.ts apps/mobile/src/data/appointments/appointment-list-input.ts apps/mobile/src/data/appointments/appointment-list-input.test.ts
  git commit -m "AP-02: Check the appointment list query"
  ```

### Task 2: Outcome fields on Appointment and a seeding helper

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (`Appointment`)
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts` (`AppointmentRow`, `SELECT_APPOINTMENT`, `toAppointment`)
- Create: `apps/mobile/src/data/appointments/appointment-test-setup.ts`
- Create: `apps/mobile/src/data/appointments/appointment-get.test.ts`

**Interfaces:**
- Produces: `Appointment.cancelReason: string | null` and `Appointment.outcomeRecordedAt: string | null` (ISO UTC), after `status`.
- Produces (test-only, `appointment-test-setup.ts`):
  ```ts
  seedAppointment(db: Database, ownerId: string, row: {
    petId: string; startsAt: string; timeZone?: string /* default 'UTC' */;
    status?: AppointmentStatus /* default 'PLANNED' */; title?: string; providerName?: string;
    location?: string | null; durationMinutes?: number /* default 30 */;
    cancelReason?: string | null; outcomeRecordedAt?: string;
  }): Promise<string> // the new record ID
  ```
  It writes the `care_records` parent (kind `APPOINTMENT`, `occurrenceDate` = `localParts(startsAt, timeZone).date`) and the `appointments` row in one `db.write`, with a fresh UUIDv7 ID (`createUuidV7`, as in `test-data.ts`). COMPLETED/MISSED set `outcome_recorded_at` (default `startsAt` + 1 hour) and `outcome_actor_id = ownerId`; CANCELED sets `cancel_reason` (default `'Clinic closed'`).

- [ ] **Step 1: Write the failing tests** in `appointment-get.test.ts` (open with `openReadyTestData({ now: NOW })`, `NOW = 2026-12-09T12:00:00Z`):
  - A visit made by `appointments.create` → `get` returns `cancelReason: null, outcomeRecordedAt: null`.
  - A seeded CANCELED visit with reason `'Clinic closed'` → `get` returns `status: 'CANCELED', cancelReason: 'Clinic closed', outcomeRecordedAt: null`.
  - A seeded COMPLETED visit with `outcomeRecordedAt: '2026-12-01T10:00:00.000Z'` → `get` returns that value and `cancelReason: null`.
  - A visit seeded for `addOtherOwnerPet`'s owner → `get` is `NOT_FOUND`.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/appointments/appointment-get.test.ts`
  Expected: FAIL — `cancelReason` missing from the result (and `seedAppointment` missing until written).

- [ ] **Step 3: Implement** `seedAppointment`, then add `a.cancel_reason, a.outcome_recorded_at` to `SELECT_APPOINTMENT`, the row type and `toAppointment`. Update `appointment-create.test.ts` expectations only if a `toEqual` on a whole `Appointment` breaks.

- [ ] **Step 4: Run all appointment tests**

  Run: `pnpm --filter mobile exec vitest run src/data/appointments`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/types.ts apps/mobile/src/data/appointments
  git commit -m "AP-02: Return the cancel reason and outcome time with an appointment"
  ```

### Task 3: `appointments.list`

**Files:**
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts`
- Create: `apps/mobile/src/data/appointments/appointment-list.test.ts`

**Interfaces:**
- Consumes: Task 1's types and `parseAppointmentListQuery`; Task 2's `seedAppointment` and outcome fields; `readOwnedPetId` (`../care-records/care-record`, accepts archived pets); `badCursor` (`../paging`); `notFound`.
- Produces: `AppointmentRepository.list(query: AppointmentListQuery): Promise<AppointmentPage>`.

The query (one `db.read`, `now = deps.now().toISOString()` read once):

| View | WHERE | ORDER / keyset |
| --- | --- | --- |
| UPCOMING | `a.status = 'PLANNED' AND a.starts_at_utc > now` | `ASC`, `(a.starts_at_utc, a.record_id) > (cursor)` |
| NEEDS_UPDATE | `a.status = 'PLANNED' AND a.starts_at_utc <= now` | `DESC`, `<` |
| HISTORY | `a.status IN ('COMPLETED','CANCELED','MISSED')` + `status`, `r.occurrence_date >= from`, `<= to` | `DESC`, `<` |

Join `care_records r` (owner + `record_id`) and `pets p` (owner + `pet_id`) for `petName`; read `limit + 1`. When `petId` is given, `readOwnedPetId` must find it or throw `notFound()`. The cursor row is looked up as an appointment of this owner (and of `petId` when given) for its `starts_at_utc`; missing → `badCursor()`. Map rows with `toAppointment` plus `petName`.

- [ ] **Step 1: Write the failing tests** in `appointment-list.test.ts`. Set up with `openReadyTestData({ now: NOW })`, two pets (`Mochi`, `Biscuit`), and `seedAppointment` rows relative to `NOW = 2026-12-09T12:00:00.000Z`. For a later clock use `createAppointmentRepository(db, { ...deps, now: () => later }, ownerId)`.
  - **Upcoming:** future Planned visits of both pets, soonest first, each with the right `petName`; Canceled and past Planned visits absent.
  - **Boundary:** a visit starting exactly at `NOW` is in NEEDS_UPDATE, not UPCOMING; one at `2026-12-09T12:00:00.001Z` is in UPCOMING; a visit that started 10 minutes ago and runs 60 minutes is in NEEDS_UPDATE.
  - **Needs Update:** past Planned visits newest first; never in HISTORY.
  - **History:** Completed, Canceled and Missed newest first; `status: 'MISSED'` returns only Missed; Planned never appears.
  - **Ties:** two visits at the same instant come back in ID order (ascending in UPCOMING, descending in HISTORY).
  - **Review Focus 5:** two visits at the same instant, zones `Pacific/Kiritimati` and `Pacific/Pago_Pago` (local dates differ) — order is by instant then ID.
  - **Date filter on local date:** a Completed visit at `2026-11-30T23:30:00.000Z` in `Asia/Tokyo` (local `2026-12-01`) is returned by `from: '2026-12-01', to: '2026-12-01'` and not by `to: '2026-11-30'`.
  - **Review Focus 3:** `from` only and `to` only each filter one side, inclusive of the given date.
  - **Pet filter:** `petId` of Mochi returns only Mochi's; an archived pet's visits are returned under its `petId` (HISTORY) and under All Pets.
  - **Same names:** two pets both named `Mochi`, same `providerName` with different `location`s → separate items with their own `petId`.
  - **Not found (Review Focus 2):** `petId` of `addOtherOwnerPet`, an unknown UUID and `'abc'` → `NOT_FOUND`.
  - **Owner safety:** a visit seeded for the other owner never appears in any view.
  - **Paging:** 25 upcoming visits → default page of 20 with `nextCursor` = 20th ID, then 5 and `nextCursor: null`; walking with `limit: 2` returns every ID once, in order.
  - **Cursor refused:** another owner's appointment ID, a medical record's ID, an unknown UUID → `VALIDATION_FAILED` with `cursor: [CURSOR_MESSAGE]`. **Review Focus 4:** under `petId` Mochi, a Biscuit visit's ID is refused the same way.
  - **Review Focus 1:** page 1 of UPCOMING (`limit: 2`) at `NOW`; then page 2 from a repository whose clock is past page 1's last visit's start (that visit is now in Needs Update) → continues with the next upcoming visits, no repeats, no error.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/appointments/appointment-list.test.ts`
  Expected: FAIL — `appointments.list is not a function`.

- [ ] **Step 3: Implement `list`** as tabled above; document it on the interface (views, order, filters, archived pets, `NOT_FOUND`, cursor rule, "reload on focus").

- [ ] **Step 4: Run all appointment tests**

  Run: `pnpm --filter mobile exec vitest run src/data/appointments`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/appointments
  git commit -m "AP-02: List appointments as Upcoming, Needs Update and History"
  ```

### Task 4: Contract, docs and backlog

**Files:**
- Modify: `apps/mobile/src/data/index.ts` (export `AppointmentView`, `AppointmentHistoryStatus`, `AppointmentListQuery`, `AppointmentListItem`, `AppointmentPage`)
- Modify: `apps/mobile/AGENTS.md` (the `appointments` bullet)
- Modify: `docs/decisions.md` (new entry `2026-12-09 — Browsing the appointment diary (AP-02)`)
- Modify: `docs/backlog.csv`

- [ ] **Step 1: Contract exports.** Add the types to `index.ts`; run `pnpm --filter mobile typecheck`. Expected: no errors.
- [ ] **Step 2: AGENTS.md.** Extend the `appointments` bullet: `list({ view, petId?, status?, from?, to?, limit?, cursor? })` → `{ data, nextCursor }`; the three views and their order; `status`/`from`/`to` only with HISTORY, dates inclusive on the local start date; each item carries `petName`; archived pets included; reload the view when the screen regains focus (a visit moves to Needs Update as time passes, which `useLiveQuery` doesn't see); Needs Update never becomes Completed on its own; `get` now returns `cancelReason` and `outcomeRecordedAt`; empty page = empty state with Add Appointment, error = Retry, never placeholder data.
- [ ] **Step 3: decisions.md.** Record: Needs Update ordered newest first (and why); History date filter on the visit's local start date; the cursor is positional across views.
- [ ] **Step 4: Backlog.** AP-02 → `In Review`; add after AP-02: `AP-02-APP,Appointment diary views and detail on the phone data layer,Task,AP,High,Proposed,AP-02 LOCAL-01,docs/spec/epics/AP.md`.
- [ ] **Step 5: Full check**

  Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then `docker compose exec -T api pnpm test:e2e`.
  Expected: all pass.

- [ ] **Step 6: Commit**

  ```bash
  git add apps/mobile/src/data/index.ts apps/mobile/AGENTS.md docs/decisions.md docs/backlog.csv
  git commit -m "AP-02: Document the appointment diary contract"
  ```

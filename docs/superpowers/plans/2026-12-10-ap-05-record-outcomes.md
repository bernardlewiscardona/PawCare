# AP-05 Record Appointment Outcomes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `appointments.recordOutcome({ id, version, outcome })` marks a started Planned visit
Completed or Missed once, and `medical.create({ …, appointmentId })` links a medical event to a
Completed visit of the same pet.

**Architecture:** Migration 0013 rebuilds `medical_events` with `appointment_id`, a same-owner,
same-pet foreign key to `appointments`, and two triggers (Completed only, link fixed).
`recordOutcome` follows AP-04's `cancel`: a `prepareOutcome` check runs in a read, then again
inside one `db.write` over `care_records`, `appointments`, `change_log`. `medical.create` checks the
visit inside its existing write; `MedicalEvent.appointmentId` flows to `get`, `listForPet` and the
timeline through `SELECT_MEDICAL`. Reminders need no code.

**Tech Stack:** TypeScript, expo-sqlite via `Database`/`SqlConnection`, Vitest (node SQLite in
tests). No `@pawcare/core` change.

**Spec:** `docs/superpowers/specs/2026-12-10-ap-05-record-outcomes-design.md` (approved) and
`docs/spec/epics/AP.md` (AP-05). Read both before starting.

## Global Constraints

- Messages, verbatim:
  - other outcome: `This visit is already marked Completed, so its outcome can't be changed.` / `This visit is already marked Missed, so its outcome can't be changed.`
  - canceled: `This visit was canceled, so no outcome can be recorded.`
  - stale (existing `CONFLICT_MESSAGE`): `This visit was changed elsewhere. Review the latest version and try again.`
  - before the start, on `fields.outcome`: `You can record what happened once the visit has started.`
  - bad link, on `fields.appointmentId`: `Choose a completed visit for this pet.`
- Change log: `appointment.completed` / `appointment.missed` with fields `['status']`; a linked `medical_event.created` adds `'appointmentId'`. Never health text.
- `outcome_actor_id` = the owner's ID; not added to `Appointment`.
- Any medical event type may be linked (user's choice); no type rule.
- An archived pet's visit is `NOT_FOUND` for `recordOutcome`.
- No reminder code, no `apps/api` change, no screen or demo-store change (`AP-05-APP`), no timeline appointment item (`MR-03-AP`).
- Commit format `AP-05: <imperative summary>`, no Claude trailers. Before calling the work done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` (e2e in the container: `docker compose exec -T api pnpm --filter api test:e2e`).

## Review Focus

- **Double tap on Completed:** two `recordOutcome` calls together both resolve to the Completed visit; one version bump, one change-log entry. Test in Task 2.
- **Completion racing a cancel:** a cancel that lands first makes the outcome a `CONFLICT` with the canceled message, not the stale one. Test in Task 2.
- **The start boundary:** exactly at `startsAt` is allowed; one millisecond before is refused, judged on UTC instants even when the visit's zone puts its local date on another day. Test in Task 2.
- **Editing a linked medical event:** `medical.update` of a linked event keeps `appointmentId` (the UPDATE must not touch `appointment_id`). Test in Task 3.
- **Upgrade of a phone with medical events already saved:** 0013 keeps every row and its checks, unlinked. Test in Task 1.

---

### Task 1: Migration 0013, `medical_events.appointment_id`

**Files:**
- Create: `apps/mobile/src/data/migrations/0013-medical-event-appointment.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts` (import, add to `MIGRATIONS`)
- Test: `apps/mobile/src/data/migrations/schema-0013.test.ts`

**Interfaces:**
- Produces: column `medical_events.appointment_id TEXT NULL`; FK `(owner_id, pet_id, appointment_id) → appointments (owner_id, pet_id, record_id)`; index `medical_events_owner_appointment (owner_id, appointment_id)`; triggers `medical_events_link_completed` (BEFORE INSERT) and `medical_events_link_fixed` (BEFORE UPDATE OF appointment_id).

- [ ] **Step 1: Write the failing tests** in `schema-0013.test.ts`, set up like `schema-0012.test.ts` (owner, two pets, a helper adding an appointment in a given status and pet, and a helper adding a medical event with optional `appointment_id`):
  - `keeps existing medical events, unlinked`: migrate to 12 (the `schema-0005.test.ts` pattern), insert a medical event, migrate on; the row is unchanged and `appointment_id` is `null`; the old checks still refuse a blank title and an unknown `event_type`.
  - `links a medical event to a completed visit of the same pet`: insert succeeds.
  - `refuses a visit that is not completed`: PLANNED, CANCELED, MISSED each reject with `/completed/i` (the trigger's message).
  - `refuses another pet's visit and an unknown visit`: rejects with `/FOREIGN KEY/`.
  - `refuses changing a link`: UPDATE to another Completed visit and to `NULL` both reject; an UPDATE of `title` on a linked row succeeds.
- [ ] **Step 2: Run and see them fail**
  Run: `pnpm --filter mobile test -- schema-0013`
  Expected: FAIL (no `appointment_id` column).
- [ ] **Step 3: Implement migration 0013** (`version: 13`, `name: 'medical-event-appointment'`): create `medical_events_v2` with 0003's columns and checks plus `appointment_id` and its FK, copy rows, `DROP TABLE medical_events`, rename, create the index and the triggers (`RAISE(ABORT, 'A medical event can only link to a completed visit')` and `RAISE(ABORT, 'A medical event''s visit link can''t change')`; the second uses `WHEN OLD.appointment_id IS NOT NEW.appointment_id`). Header comment: why a rebuild, erd-review item 12, AP-05. Register in `index.ts`.
- [ ] **Step 4: Run the schema tests**
  Run: `pnpm --filter mobile test -- migrations`
  Expected: PASS, all schema files (0003's medical tests included).
- [ ] **Step 5: Commit** `AP-05: Link medical events to a completed visit in the phone schema`

### Task 2: `appointments.recordOutcome`

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (after `CancelAppointmentInput`), `apps/mobile/src/data/index.ts` (re-export)
- Modify: `apps/mobile/src/data/appointments/appointment-input.ts` (after `parseCancelAppointmentInput`)
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts` (interface doc comment, messages, `prepareOutcome`, `recordOutcome`)
- Test: `apps/mobile/src/data/appointments/appointment-outcome.test.ts` (new); `reminders/appointment-reminders.test.ts` and `inbox/inbox-appointment.test.ts` (one test each)

**Interfaces:**
- Produces: `type AppointmentOutcome = 'COMPLETED' | 'MISSED'`; `interface RecordAppointmentOutcomeInput { id: string; version: number; outcome: AppointmentOutcome }`; `AppointmentRepository.recordOutcome(input: RecordAppointmentOutcomeInput): Promise<Appointment>`; `parseRecordOutcomeInput(input: unknown): RecordAppointmentOutcomeInput` (keys `id`, `version`, `outcome`; `checkIdAndVersion`; `outcome` not one of the two → `fields.outcome: [INVALID]`).

- [ ] **Step 1: Write the failing tests** in `appointment-outcome.test.ts`, with the setup of `appointment-cancel.test.ts` (`NOW` 2026-12-09T12:00Z, a `later` repository at `LATER`, `seedPast`, `archivePet`, a log reader for `appointment.completed`/`appointment.missed`):
  - `marks a Needs Update visit Completed`: status `COMPLETED`, `outcomeRecordedAt` = `LATER` ISO, `version` 2; raw row `outcome_actor_id` = `ownerId`; one log `{ action: 'appointment.completed', entity_version: 2, fields: '["status"]' }`; `list({ view: 'NEEDS_UPDATE' })` no longer has it, `list({ view: 'HISTORY', status: 'COMPLETED' })` does.
  - `marks a visit Missed` (same checks, `appointment.missed`, `status: 'MISSED'` filter).
  - `a repeat of the same outcome writes nothing`: second call with version 1 returns the stored visit (version 2), one log entry.
  - `a double tap records once`: `Promise.all` of two Completed calls → both version 2, one log.
  - `refuses the other outcome`: Completed then Missed → `CONFLICT`, message `…marked Completed, so its outcome can't be changed.`, `current.status` `COMPLETED`; and the reverse with Missed.
  - `refuses a canceled visit`: seeded `CANCELED` → `CONFLICT`, canceled message.
  - `refuses a stale version`: version 99 → `CONFLICT` stale message, `current.version` 1, nothing written.
  - `refuses a visit that hasn't started`: a visit created through `create` (2027) → `VALIDATION_FAILED`, `fields.outcome` = the before-start message, nothing written; `cancel` on it still succeeds.
  - `allows exactly the start, not a millisecond before`: with the `later` repository (clock `LATER`), a visit seeded to start at `LATER` with `timeZone: 'Pacific/Kiritimati'` (its local date is the next day) is recorded; one seeded to start at `LATER + 1 ms` is refused with the before-start error.
  - `a cancel landing first wins`: `Promise.allSettled([appointments.cancel(...), appointments.recordOutcome(...)])` (cancel first, both version 1) → the outcome is `CONFLICT` with the canceled message.
  - `NOT_FOUND`: archived pet's visit, another owner's (`addOtherOwnerPet` + `seedAppointment`), unknown UUID, `'not-a-uuid'`.
  - `shape errors`: unknown key, `outcome: 'CANCELED'`, `outcome` missing, `version: '1'`.
  - `a recorded visit is read-only`: `update` → the not-Planned `CONFLICT`; `cancel` → `…marked Completed, so it can't be canceled.`
  - `writes only the three tables`: `vi.spyOn(db, 'write')` called with `['care_records', 'appointments', 'change_log']`.
  - `time passing completes nothing`: a past Planned visit read at a much later clock is still `PLANNED`.

  In `appointment-reminders.test.ts`: `cancels a pending reminder when an outcome is recorded` (a visit inside the lead window with its reminder pending, start passed via the clock, `recordOutcome`, run the pass → the reminder is `CANCELED`, no new one). In `inbox-appointment.test.ts`: `a delivered reminder opens as unavailable after an outcome` (mirrors AP-04's cancel test).
- [ ] **Step 2: Run and see them fail**
  Run: `pnpm --filter mobile test -- appointment-outcome appointment-reminders inbox-appointment`
  Expected: FAIL (`recordOutcome` is not a function).
- [ ] **Step 3: Implement** the types, `parseRecordOutcomeInput`, and in the repository:
  - `const outcomeLocked = (status) => \`This visit is already marked ${OUTCOME_LABEL[status]}, so its outcome can't be changed.\``, `CANCELED_NO_OUTCOME`, `NOT_STARTED` constants.
  - `prepareOutcome(c, dto, now: Date): Promise<{ done: Appointment } | { current: Appointment }>` with the design's order: `readActiveAppointment` → `notFound`; same outcome → `{ done }`; other outcome → `conflict(outcomeLocked)`; canceled → `conflict(CANCELED_NO_OUTCOME)`; version → `conflict(CONFLICT_MESSAGE)`; `Date.parse(current.startsAt) > now.getTime()` → `validationFailed({ outcome: [NOT_STARTED] })`.
  - `recordOutcome`: one `deps.now()` per call; read, then the write as `cancel` does; `UPDATE appointments SET status = ?, outcome_recorded_at = ?, outcome_actor_id = ?`; log `appointment.${outcome.toLowerCase()}` with `['status']`.
  - Interface doc comment in the style of `cancel`'s (order, repeat safety, `outcomeRecordedAt`, reminders need no call, never inferred).
- [ ] **Step 4: Run the appointment, reminder and inbox tests**
  Run: `pnpm --filter mobile test -- appointment reminders inbox`
  Expected: PASS.
- [ ] **Step 5: Commit** `AP-05: Record a visit's outcome once its start has passed`

### Task 3: Linked medical event

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (`MedicalEvent.appointmentId`, `CreateMedicalEventInput.appointmentId?`)
- Modify: `apps/mobile/src/data/medical/medical-input.ts` (`appointmentId` in the create keys only)
- Modify: `apps/mobile/src/data/medical/medical-repository.ts` (`MedicalRow`, `SELECT_MEDICAL`, `toMedicalEvent`, `create`, interface doc comment)
- Test: `apps/mobile/src/data/medical/medical-link.test.ts` (new); fix existing exact-shape expectations (`medical-*.test.ts`, `timeline-repository.test.ts`) with `appointmentId: null`

**Interfaces:**
- Consumes: `recordOutcome` (Task 2) to make Completed visits in tests, or `seedAppointment(..., { status: 'COMPLETED' })`.
- Produces: `MedicalEvent.appointmentId: string | null`; `CreateMedicalEventInput.appointmentId?: string`.

- [ ] **Step 1: Write the failing tests** in `medical-link.test.ts`:
  - `links an event to a completed visit`: `create({ petId, eventType: 'DIAGNOSIS', title: 'Ear infection', occurrenceDate: '2026-12-08', appointmentId })` → `appointmentId` set; `get`, `listForPet` and `timeline` return it; the log's fields end with `'appointmentId'`; the visit is unchanged (same version).
  - `any type can be linked`: `eventType: 'VISIT'` links.
  - `several events link to one visit`.
  - `refuses a visit that isn't completed`: Planned, Missed, Canceled → `VALIDATION_FAILED`, `fields.appointmentId` = `['Choose a completed visit for this pet.']`, nothing written.
  - `refuses another pet's visit` → the same field error.
  - `unknown or another owner's visit is NOT_FOUND` (also `'not-a-uuid'`).
  - `appointmentId must be a string` → `fields.appointmentId: [INVALID]`.
  - `the link is fixed`: `update({ id, version, appointmentId })` → `fields.appointmentId: [NOT_ALLOWED]`; `update` of the title keeps `appointmentId`; `void` keeps it.
  - `unlinked events say null`: a plain create has `appointmentId: null`.
- [ ] **Step 2: Run and see them fail**
  Run: `pnpm --filter mobile test -- medical-link`
  Expected: FAIL (`appointmentId` refused as an unknown key).
- [ ] **Step 3: Implement**: parse `appointmentId` (string when present) on create only; in `create`, after the pet check and before MR-01's field rules, when `appointmentId` is set read `SELECT pet_id, status FROM appointments WHERE owner_id = ? AND record_id = ?` → no row (or malformed ID) `notFound()`; other pet or not `COMPLETED` → `validationFailed({ appointmentId: [...] })`; insert `appointment_id`; add `'appointmentId'` to the log fields when set. Add `m.appointment_id` to `SELECT_MEDICAL` and map it. Leave `update`'s UPDATE statement without `appointment_id`.
- [ ] **Step 4: Run the medical, timeline and full mobile suites**
  Run: `pnpm --filter mobile test`
  Expected: PASS.
- [ ] **Step 5: Commit** `AP-05: Link a medical event to a completed visit`

### Task 4: Contract notes, decision, backlog

**Files:**
- Modify: `apps/mobile/AGENTS.md` (new `appointments.recordOutcome` (AP-05) bullet after the AP-04 one; the AP-02 bullet's "`null` until AP-05 exists" → set by `recordOutcome`; the `medical.create` bullet gains `appointmentId`)
- Modify: `docs/decisions.md` (2026-12-10 AP-05 entry: the user's choices — link in AP-05, through `medical.create`, any type — and our calls from the design)
- Modify: `docs/backlog.csv` (AP-05 → In Review; add `AP-05-APP,Outcome sheet, Completed and Missed visit screens and visit notes on the phone data layer,Task,AP,High,Proposed,AP-05 LOCAL-01,docs/spec/epics/AP.md`, quoting the title since it has commas)
- Modify: the design doc's status line → `approved 10 Dec 2026`

- [ ] **Step 1: Write the docs.** The AGENTS bullet names: the order of refusals with each message, repeat safety, `outcomeRecordedAt`, refused before the start (hide or disable the action until then, and for an archived pet), never inferred, watch `['appointments', 'care_records', 'pets']`, reminders need no call. The medical bullet: `appointmentId` only for a Completed visit of the same pet, fixed once set, any type; show a linked event as notes from that visit.
- [ ] **Step 2: Full verification**
  Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then `docker compose exec -T api pnpm --filter api test:e2e`
  Expected: all pass.
- [ ] **Step 3: Commit** `AP-05: Document recording outcomes and linked medical events`

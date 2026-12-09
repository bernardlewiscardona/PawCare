# RM-02-AP Appointment Reminders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One reminder before each Planned visit, at the owner's lead time with a 1-hour fallback, never after the start, shown and handled in the reminder inbox (RM-04-AP folded in).

**Architecture:** A new `SourceAdapter` (`appointmentSource`) feeds the existing reconcile pass; the engine's retire, versioning, outage and `expiresAt` rules do the rest. `checkSource`, the inbox list and snooze learn the `'APPOINTMENT'` kind. No migration.

**Tech Stack:** TypeScript, SQLite (`apps/mobile/src/data`), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-09-rm-02-ap-appointment-reminders-design.md`

## Global Constraints

- The API is parked: nothing under `apps/api` changes. No migration.
- Every query filters by `owner_id`; archived pets' visits never remind and their items stay hidden.
- `plannedTrigger` = start − `prefs.appointmentLeadMinutes` (60 or 1440); `lateTrigger` = start − 60 minutes if that is after now, else `null`; `expiresAt` = start; `occurrenceKey` = `appointment:{recordId}:{startsAtUtc}`.
- Only `status = 'PLANNED'` visits with `starts_at_utc > now` are wanted.
- Snooze refusal copy, verbatim: `"The visit starts before then, so this reminder can't be snoozed."`
- Reminders never act on their own: nothing here changes an appointment.
- Notifications stay generic (no change to `notification-sync` content).
- Commits: `RM-02-AP: <imperative summary>`, repo identity, no Claude trailer.
- Done means: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then `docker compose exec -T api pnpm test:e2e`.

## Review Focus

1. A visit starting in under an hour when saved (both leads) gets no reminder and no error.
2. A snooze whose follow-up would land exactly on the start is refused with the appointment copy (boundary `expiresAt <= triggerAt`).
3. A pending reminder whose visit started while the phone was off is never delivered (the pass retires it before delivery).
4. Two Planned visits for the same pet remind independently; canceling one leaves the other's reminder pending.
5. An already-shown reminder for a visit that was later moved (old key) still opens to the visit while it is Planned.

Each has a test in the task that owns it (Tasks 1, 4, 2, 2, 3).

---

### Task 1: The appointment source

**Files:**
- Create: `apps/mobile/src/data/reminders/appointment-source.ts`
- Create: `apps/mobile/src/data/reminders/appointment-source.test.ts`
- Modify: `apps/mobile/src/data/reminders/source.ts` (`ReminderKind` gains `'APPOINTMENT'`)

**Interfaces:**
- Produces: `export const appointmentSource: SourceAdapter` with `kind: 'APPOINTMENT'`; each `DesiredOccurrence` is `{ source: { kind: 'APPOINTMENT', id: recordId }, occurrenceKey, plannedTrigger, lateTrigger, expiresAt }`.
- Produces: `export const appointmentKey = (recordId: string, startsAt: string) => \`appointment:${recordId}:${startsAt}\``.
- Consumes: `SourceContext` (`prefs.appointmentLeadMinutes`, `now`, `ownerId`).

- [ ] **Step 1: Write the failing tests** in `appointment-source.test.ts`. Set up like `vaccine-source.test.ts` (`openReadyTestData({ now: NOW })`, `NOW = 2026-12-03T00:00:00.000Z`, `desired()` reading prefs then calling `appointmentSource.desired`). Make visits with `appointments.create` (zone `'UTC'` keeps the arithmetic plain) or, for past/other statuses, `seedAppointment` from `../appointments/appointment-test-setup`.
  - A visit at `2026-12-05T09:00Z` with the default 24-hour lead → exactly `[{ source: { kind: 'APPOINTMENT', id }, occurrenceKey: \`appointment:${id}:2026-12-05T09:00:00.000Z\`, plannedTrigger: '2026-12-04T09:00:00.000Z', lateTrigger: '2026-12-05T08:00:00.000Z', expiresAt: '2026-12-05T09:00:00.000Z' }]`.
  - After `reminderPreferences.update({ version: 1, appointmentLeadMinutes: 60 })` → `plannedTrigger: '2026-12-05T08:00:00.000Z'`.
  - A visit at `2026-12-03T03:00Z` (3 hours ahead, 24-hour lead) → `lateTrigger: '2026-12-03T02:00:00.000Z'`.
  - **Review Focus 1:** a visit at `2026-12-03T00:30Z` → `lateTrigger: null`, for both leads.
  - Canceled, Completed, Missed, a Planned visit that started (`seedAppointment` at `2026-12-02T23:00Z`), a visit starting exactly at `NOW`, and a visit of an archived pet → not in the result.
  - Another owner's Planned visit (`addOtherOwnerPet` + `seedAppointment`) → not in the result.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/reminders/appointment-source.test.ts`
  Expected: FAIL — cannot resolve `./appointment-source`.

- [ ] **Step 3: Implement `appointmentSource`.** One query: `appointments a` joined to `pets p` on owner and pet, `a.owner_id = ? AND a.status = 'PLANNED' AND a.starts_at_utc > ? AND p.archived_at IS NULL`, ordered by `a.starts_at_utc, a.record_id`. Times by millisecond arithmetic on `Date.parse`, written with `toISOString()`.

- [ ] **Step 4: Run to verify it passes** (same command). Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/reminders/source.ts apps/mobile/src/data/reminders/appointment-source.ts apps/mobile/src/data/reminders/appointment-source.test.ts
  git commit -m "RM-02-AP: Derive a reminder for each upcoming visit"
  ```

### Task 2: Wire it into the reminder pass

**Files:**
- Modify: `apps/mobile/src/data/reminders/reminders-repository.ts` (`DEFAULT_ADAPTERS` gains `appointmentSource`)
- Modify: `apps/mobile/src/lib/reminder-runner.ts` (`WATCHED_TABLES` gains `'appointments'`)
- Modify: `apps/mobile/src/lib/reminder-runner.test.ts`
- Create: `apps/mobile/src/data/reminders/appointment-reminders.test.ts`

**Interfaces:**
- Consumes: Task 1's `appointmentSource`, `appointmentKey`.
- Produces: appointment occurrences stored by `reminders.reconcile()` with `care_record_kind = 'APPOINTMENT'`.

- [ ] **Step 1: Write the failing tests.** In `reminder-runner.test.ts`: `expect(WATCHED_TABLES).toContain('appointments')`. In `appointment-reminders.test.ts`, with `remindersAt(iso)` = `createRemindersRepository(db, { ...deps, now: () => new Date(iso) }, ownerId)` and a helper reading the occurrences of a source (`state`, `trigger_at_utc`, `occurrence_key`, `available_at`):
  - A pass at `NOW` stores one PENDING occurrence at start − 24 h for a visit made with `appointments.create`.
  - Canceling the visit (`UPDATE appointments SET status = 'CANCELED'`, as AP-04 will) then a pass → that occurrence `CANCELED`; archiving the pet instead → not PENDING any more.
  - **Review Focus 4:** two visits for the same pet; cancel one; a pass → the other's occurrence is still PENDING at its trigger.
  - Outage: a pass at `NOW`, then the next pass 20 minutes after the trigger (visit not started) → `AVAILABLE`, and `isDelayed(trigger, available_at)` is true.
  - **Review Focus 3:** with the 1-hour lead, the next pass 2 hours after the trigger (visit started an hour ago) → not `AVAILABLE` and never shown later.
  - Lead switch 1 h → 24 h on a visit 5 hours ahead (pass, update prefs, pass) → the same occurrence row is still PENDING at start − 1 h (same ID, no new version).
  - Lead switch 24 h → 1 h on a visit 30 hours ahead → the PENDING occurrence is at start − 1 h.
  - A visit saved 3 hours ahead with the 24-hour lead → PENDING at start − 1 h.
  - Moving the start (`UPDATE appointments SET starts_at_utc, ends_at_utc`, as AP-03 will) then a pass → the old key is no longer PENDING; a PENDING occurrence exists with `appointmentKey(id, newStart)`.
  - Changing the owner's time zone (`owner.update`) then a pass → the trigger is unchanged.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/reminders/appointment-reminders.test.ts src/lib/reminder-runner.test.ts`
  Expected: FAIL — no occurrences stored, and `WATCHED_TABLES` lacks `'appointments'`.

- [ ] **Step 3: Add `appointmentSource` to `DEFAULT_ADAPTERS` and `'appointments'` to `WATCHED_TABLES`.** If a test shows the engine needs more (e.g. a table list for `db.write`), make the smallest change and ledger it.

- [ ] **Step 4: Run all reminder and runner tests**

  Run: `pnpm --filter mobile exec vitest run src/data/reminders src/lib/reminder-runner.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/reminders apps/mobile/src/lib/reminder-runner.ts apps/mobile/src/lib/reminder-runner.test.ts
  git commit -m "RM-02-AP: Schedule appointment reminders in the reminder pass"
  ```

### Task 3: Checking an appointment reminder's source

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (`SourceCheck`)
- Modify: `apps/mobile/src/data/reminders/reminders-repository.ts` (`checkSourceIn`)
- Test: `apps/mobile/src/data/reminders/appointment-reminders.test.ts` (new `describe('checkSource')`)

**Interfaces:**
- Produces: `SourceCheck` gains `| { available: true; kind: 'APPOINTMENT'; petId: string; appointmentId: string }`.
- Consumes: Task 2's stored occurrences.

- [ ] **Step 1: Write the failing tests** (`reminders.checkSource(occurrenceId)`):
  - A pending appointment reminder → `{ available: true, kind: 'APPOINTMENT', petId, appointmentId }`.
  - After the visit's start (clock moved, visit still Planned, occurrence delivered earlier) → still available.
  - Visit Canceled, Completed or Missed, or pet archived → `{ available: false }`.
  - **Review Focus 5:** an occurrence delivered for the old start, then the visit moved (still Planned) → still available with the same `appointmentId`.
  - A malformed appointment key (occurrence row written by SQL with key `appointment:x`) → `{ available: false }`.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/reminders/appointment-reminders.test.ts`
  Expected: FAIL — `checkSource` answers `{ available: false }` for appointment items.

- [ ] **Step 3: Implement.** Allow `'APPOINTMENT'` in `checkSourceIn`'s kind filter; parse `rootKey` with `/^appointment:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2}T[\d:.]+Z)$/`, require group 1 = the schedule's source ID, then read the visit (`status = 'PLANNED'`, pet not archived, owner-scoped).

- [ ] **Step 4: Run reminder tests**

  Run: `pnpm --filter mobile exec vitest run src/data/reminders`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/types.ts apps/mobile/src/data/reminders
  git commit -m "RM-02-AP: Check an appointment reminder's visit when it is opened"
  ```

### Task 4: Appointment reminders in the inbox (RM-04-AP)

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (`InboxItem.kind` gains `'APPOINTMENT'`)
- Modify: `apps/mobile/src/data/inbox/inbox-repository.ts` (`FROM_DELIVERED`, the title `CASE`, `snooze`)
- Modify: `apps/mobile/src/data/inbox/inbox-test-setup.ts` (`addAppointment`, `firedAppointment`; `sql` also writes `'appointments'`)
- Create: `apps/mobile/src/data/inbox/inbox-appointment.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces (test setup): `APPOINTMENT_STARTS = '2026-12-04T01:00:00.000Z'` (09:00 Manila on 4 Dec), `APPOINTMENT_FIRES = '2026-12-03T01:00:00.000Z'` (24 h before); `addAppointment()` creates the visit with `appointments.create` at `START` (`startDate '2026-12-04'`, `startTime '09:00'`, `timeZone 'Asia/Manila'`, title `'Annual checkup'`) and runs `pass(START)`; `firedAppointment(at = plus(APPOINTMENT_FIRES, 1))` as the other `fired…` helpers.

- [ ] **Step 1: Write the failing tests** in `inbox-appointment.test.ts`:
  - `list()` after `firedAppointment()` → one item `{ kind: 'APPOINTMENT', title: 'Annual checkup', petId, petName: 'Mochi', triggerAt: APPOINTMENT_FIRES, readAt: null }`; `unreadCount()` → 1.
  - `dismiss` hides it; `markDone` → `CONFLICT`.
  - `snooze` at `plus(APPOINTMENT_FIRES, 5)` → a follow-up at +15 minutes.
  - **Review Focus 2:** `snooze` at `plus(APPOINTMENT_STARTS, -15)` (follow-up exactly at the start) → `CONFLICT` with message `"The visit starts before then, so this reminder can't be snoozed."`; at `plus(APPOINTMENT_STARTS, -10)` → the same.
  - `snooze` after the start (`plus(APPOINTMENT_STARTS, 5)`, visit still Planned) → the same message.
  - `snooze` after the visit is canceled → `CONFLICT` with `'This reminder is no longer available.'`.
  - `open(id)` → `source: { available: true, kind: 'APPOINTMENT', appointmentId }` and the item marked read; after cancel → `source: { available: false }`.
  - Archiving the pet hides the item from `list` and `unreadCount`.

- [ ] **Step 2: Run to verify it fails**

  Run: `pnpm --filter mobile exec vitest run src/data/inbox/inbox-appointment.test.ts`
  Expected: FAIL — the list is empty (appointment kinds are filtered out).

- [ ] **Step 3: Implement.** In `FROM_DELIVERED`, `LEFT JOIN appointments ap ON s.care_record_kind = 'APPOINTMENT' AND ap.owner_id = s.owner_id AND ap.record_id = s.care_record_id`, add `'APPOINTMENT'` to the kind filter and `WHEN s.care_record_kind = 'APPOINTMENT' THEN ap.title` to the title. In `snooze`, for an `'APPOINTMENT'` item: if the source no longer wants it and the visit is still Planned with `starts_at_utc <= triggerAt`, or `desired.expiresAt <= triggerAt`, refuse with the appointment copy; otherwise keep the existing refusals.

- [ ] **Step 4: Run all inbox and reminder tests**

  Run: `pnpm --filter mobile exec vitest run src/data/inbox src/data/reminders`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/src/data/types.ts apps/mobile/src/data/inbox
  git commit -m "RM-02-AP: Show appointment reminders in the inbox"
  ```

### Task 5: Contract, docs and backlog

**Files:**
- Modify: `apps/mobile/AGENTS.md` (the `inbox` and `appointments` bullets, and the reminder sources note)
- Modify: `docs/decisions.md` (new entry `2026-12-09 — Appointment reminders (RM-02-AP, with RM-04-AP)`)
- Modify: `docs/backlog.csv`

- [ ] **Step 1: AGENTS.md.** Inbox: items can be `kind: 'APPOINTMENT'` (title = visit title); `open` returns `source.kind: 'APPOINTMENT'` with `appointmentId` while the visit is Planned and its pet active (route to the visit; after its start it is in Needs Update); snooze can be refused with the appointment copy; Done is refused. Appointments: replace "Reminders for appointments arrive with `RM-02-AP`" with the timing rule (lead from settings, 1-hour fallback, nothing after the start, nothing for a visit saved under an hour ahead), and note that canceling, outcomes and rescheduling need no reminder calls: the pass follows the visit.
- [ ] **Step 2: decisions.md.** Record: RM-04-AP folded in (user's choice); the 1-hour fallback (user's choice, with the two examples); key carries the start so AP-03 needs no reminder code; available-after-start for opening; no exact alarms.
- [ ] **Step 3: Backlog.** `RM-02-AP` → `In Review`; `RM-04-AP` → `In Review`.
- [ ] **Step 4: Full check**

  Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then `docker compose exec -T api pnpm test:e2e`.
  Expected: all pass.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/mobile/AGENTS.md docs/decisions.md docs/backlog.csv
  git commit -m "RM-02-AP: Document appointment reminders"
  ```

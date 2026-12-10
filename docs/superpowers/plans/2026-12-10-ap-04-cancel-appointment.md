# AP-04 Cancel a Recorded Appointment — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `appointments.cancel({ id, version, reason? })` on the phone data layer: a Planned visit
becomes Canceled with an optional reason, safely repeatable, with `canceledAt` on every visit.

**Architecture:** A cancel-reason rule and the diary-only message go in `@pawcare/core`.
`createAppointmentRepository().cancel` follows `update`: it checks first in a read (so refusals and
repeats wake no watcher), then re-checks inside one `db.write` over `care_records`, `appointments`
and `change_log`. `canceledAt` is derived from `care_records.updated_at` in `toAppointment`.
Reminders need no code: the appointment source only wants Planned visits.

**Tech Stack:** TypeScript, expo-sqlite via the `Database`/`SqlConnection` wrappers, Vitest,
`@pawcare/core` (ESM, consumed from `dist`: run `pnpm --filter @pawcare/core build` after Task 1).

**Spec:** `docs/superpowers/specs/2026-12-10-ap-04-cancel-appointment-design.md` (approved) and
`docs/spec/epics/AP.md` (AP-04). Read both before starting.

## Global Constraints

- Copy, verbatim: `APPOINTMENT_CANCELED_MESSAGE` = `This cancels the diary entry only. Contact your clinic separately` (no final full stop).
- Completed/Missed conflict message: `This visit is already marked Completed, so it can't be canceled.` / `This visit is already marked Missed, so it can't be canceled.`
- Stale conflict message (existing `CONFLICT_MESSAGE`): `This visit was changed elsewhere. Review the latest version and try again.`
- Reason error: `Enter a reason of up to 500 characters.` Reason length is counted in code points, trimmed; blank → `null`.
- Change log: action `appointment.canceled`, fields `['status']` or `['status', 'cancelReason']`; never the reason text.
- No migration, no reminder code, no change to `apps/api`, no screen or demo-store change (`AP-04-APP`).
- Commit format `AP-04: <imperative summary>`, no Claude trailers. Before calling the work done: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.

## Review Focus

- **Double tap (two cancels in flight together):** both resolve to the Canceled visit; one version bump, one change-log entry. The in-write re-check must return an already-Canceled visit, not throw. Test in Task 2.
- **Reason of emoji or accented text:** 500 code points are accepted (the SQLite CHECK counts characters), 501 refused. Test in Task 1.
- **Whitespace-only reason:** stored as `null`, change log lists only `status`. Test in Task 2.
- **Outcome recorded after the owner opened the visit, then a cancel with the old version:** the status message (Completed/Missed) wins over the stale message. Test in Task 2.
- **Retry after a lost answer with the old version and a different reason:** returns the stored visit with the first reason, nothing written. Test in Task 2.

---

### Task 1: Core cancel rule and message

**Files:**
- Modify: `packages/core/src/appointment-rules.ts` (after `APPOINTMENT_UPDATED_MESSAGE`)
- Modify: `packages/core/src/index.ts` (the `./appointment-rules.js` export list)
- Test: `packages/core/src/appointment-rules.spec.ts`

**Interfaces:**
- Produces: `APPOINTMENT_CANCELED_MESSAGE: string`; `normalizeCancelReason(value: string | null | undefined): string | null | RuleError`.

- [ ] **Step 1: Write the failing tests** in `appointment-rules.spec.ts`:

```ts
it('exports the cancel copy verbatim', () => {
  expect(APPOINTMENT_CANCELED_MESSAGE).toBe(
    'This cancels the diary entry only. Contact your clinic separately',
  );
});

it('cancel reason: optional, trimmed, up to 500 code points', () => {
  const error = { error: 'Enter a reason of up to 500 characters.' };
  expect(normalizeCancelReason(undefined)).toBeNull();
  expect(normalizeCancelReason(null)).toBeNull();
  expect(normalizeCancelReason('   ')).toBeNull();
  expect(normalizeCancelReason(' Clinic closed ')).toBe('Clinic closed');
  expect(normalizeCancelReason('🐶'.repeat(500))).toBe('🐶'.repeat(500));
  expect(normalizeCancelReason('é'.repeat(501))).toEqual(error);
});
```

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @pawcare/core test -- appointment-rules`
Expected: FAIL, `APPOINTMENT_CANCELED_MESSAGE` / `normalizeCancelReason` not exported.

- [ ] **Step 3: Implement** both in `appointment-rules.ts` (doc comment: shown on the Cancel confirmation, verbatim, AP-04; the clinic isn't told). `normalizeCancelReason` reuses the file's private `optionalText(value, 500, …)` after mapping `null`/`undefined` to `null`. Export both from `index.ts`.

- [ ] **Step 4: Run and build**

Run: `pnpm --filter @pawcare/core test -- appointment-rules && pnpm --filter @pawcare/core build`
Expected: PASS, build succeeds.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/appointment-rules.ts packages/core/src/appointment-rules.spec.ts packages/core/src/index.ts
git commit -m "AP-04: Add the cancel reason rule and diary-only cancel message"
```

---

### Task 2: `appointments.cancel` and `canceledAt`

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (`Appointment`: add `canceledAt`; add `CancelAppointmentInput` after `UpdateAppointmentInput`)
- Modify: `apps/mobile/src/data/appointments/appointment-input.ts` (add `parseCancelAppointmentInput`)
- Modify: `apps/mobile/src/data/appointments/appointment-repository.ts` (interface doc + `cancel`; `toAppointment`)
- Modify: `apps/mobile/src/data/index.ts` (re-export `CancelAppointmentInput` next to `UpdateAppointmentInput`, line ~60)
- Test: `apps/mobile/src/data/appointments/appointment-cancel.test.ts` (new); `appointment-get.test.ts` (`canceledAt`)

**Interfaces:**
- Consumes: `normalizeCancelReason`, `APPOINTMENT_CANCELED_MESSAGE` (Task 1); `checkIdAndVersion`, `rejectUnknown`, `asRecord`, `INVALID` as in `parseUpdateAppointmentInput`; `readActiveAppointment`, `readAppointment`, `toAppointment`, `recordChange`, `conflict`, `notFound`, `validationFailed`, `CONFLICT_MESSAGE` in the repository.
- Produces:
  - `Appointment.canceledAt: string | null` — "ISO UTC: when it was canceled (AP-04); otherwise null." Equals `updatedAt` when `status === 'CANCELED'`.
  - `interface CancelAppointmentInput { id: string; version: number; reason?: string | null }`
  - `AppointmentRepository.cancel(input: CancelAppointmentInput): Promise<Appointment>`

- [ ] **Step 1: Write the failing tests** in `appointment-cancel.test.ts`, reusing the helpers and `setup()` shape of `appointment-update.test.ts` (`rejection`, `fieldsOf`, `currentOf`, `NOW`/`LATER`, `later` repository, `seedPast`, `archivePet`, `addOtherOwnerPet`), with a `cancelLogs(id)` reading `change_log` rows where `action = 'appointment.canceled'`. Tests and their assertions:

  - `cancels a future Planned visit with a reason` — `later.cancel({ id, version: 1, reason: ' Clinic closed ' })` → `{ status: 'CANCELED', cancelReason: 'Clinic closed', version: 2, updatedAt: LATER iso, canceledAt: LATER iso }`; `appointments.list({ view: 'UPCOMING' })` no longer has it; `list({ view: 'HISTORY', status: 'CANCELED' })` has it with `cancelReason` and `canceledAt`; `cancelLogs` = `[{ entity_version: 2, fields: '["status","cancelReason"]' }]`.
  - `cancels a Needs Update visit (no cutoff after the start)` — `seedPast()` then `cancel({ id, version: 1 })` → `status: 'CANCELED'`, `cancelReason: null`; it leaves `NEEDS_UPDATE`.
  - `stores a blank reason as no reason` — `reason: '   '` → `cancelReason: null`; log fields `'["status"]'`.
  - `answers a repeated cancel with the canceled visit and writes nothing` — cancel, then `cancel({ id, version: 1, reason: 'Other' })` → equals the first result (`version: 2`, `cancelReason` from the first call); one log entry.
  - `handles a double tap: two cancels at once` — `Promise.all([cancel(v1), cancel(v1)])` → both `status: 'CANCELED'`, `version: 2`; one log entry.
  - `refuses a Completed or Missed visit with its status` (`it.each(['COMPLETED', 'MISSED'])`) — `seedPast(status)`; `cancel({ id, version: 1 })` → `CONFLICT`, message per Global Constraints (`Completed` / `Missed`), `currentOf(e).status === status`; no log entry. Also with `version: 99` → same status message (status beats stale).
  - `refuses a stale version` — after an `update` to version 2, `cancel({ id, version: 1 })` → `CONFLICT` with the stale message, `currentOf(e).version === 2`, visit still `PLANNED`.
  - `hides archived, unknown and other owners' visits` — archived pet's visit, `addOtherOwnerPet` visit, an unknown UUID, `'not-a-uuid'` → each `NOT_FOUND`.
  - `checks the reason` — 501 characters → `VALIDATION_FAILED`, `fieldsOf(e).reason` = `['Enter a reason of up to 500 characters.']`, visit still `PLANNED`.
  - `checks the shape` — `{ id, version: 1, petId }` → `fieldsOf(e).petId`; `reason: 5` → `fieldsOf(e).reason`; `version: 0` → `fieldsOf(e).version`; all `VALIDATION_FAILED`.
  - `makes a canceled visit read-only` — after cancel, `update({ id, version: 2, notes: 'x' })` → `CONFLICT` "This visit is no longer planned, so it can't be changed."
  - `writes only care_records, appointments and change_log` — spy on `data.db.write` (or wrap it) and assert the table list passed is exactly `['care_records', 'appointments', 'change_log']`.

  In `appointment-get.test.ts`: `canceledAt` is `null` for Planned, Completed and Missed visits, and equals `updatedAt` for a seeded Canceled one.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/appointments/appointment-cancel.test.ts src/data/appointments/appointment-get.test.ts`
Expected: FAIL (`cancel` is not a function; `canceledAt` undefined).

- [ ] **Step 3: Add `canceledAt` and `CancelAppointmentInput`** to `types.ts`; in `toAppointment` set `canceledAt: row.status === 'CANCELED' ? row.updated_at : null`.

- [ ] **Step 4: Implement `parseCancelAppointmentInput(input: unknown): CancelAppointmentInput`** in `appointment-input.ts`: allowed keys `id`, `version`, `reason`; `checkIdAndVersion`; `reason` must be `undefined`, `null` or a string, else `INVALID`; throw `validationFailed` when any error.

- [ ] **Step 5: Implement `cancel`** in the repository, with its interface doc (order of refusals, repeat-safe, reminders need no call, show `APPOINTMENT_CANCELED_MESSAGE`). Shape:
  - A `prepareCancel(c, dto)` helper returning either `{ done: Appointment }` or `{ current, reason }`, in this order: `readActiveAppointment` → `notFound()`; `status === 'CANCELED'` → `done`; `COMPLETED`/`MISSED` → `conflict(<status message>, current)`; `version !== dto.version` → `conflict(CONFLICT_MESSAGE, current)`; `normalizeCancelReason(dto.reason)` rule error → `validationFailed({ reason: [error] })`.
  - Run it in `db.read`; return `done` without writing. Otherwise `db.write(['care_records', 'appointments', 'change_log'], …)` runs it again (return `done` there too), then: `UPDATE care_records SET version = version + 1, updated_at = ? WHERE owner_id = ? AND id = ? AND version = ?` (0 changes → stale `CONFLICT`); `UPDATE appointments SET status = 'CANCELED', cancel_reason = ? WHERE owner_id = ? AND record_id = ?`; `recordChange` with `entityType: 'care_record'`, `entityVersion: current.version + 1`, `action: 'appointment.canceled'`, the fields from Global Constraints; return `toAppointment(await readAppointment(...))`.

- [ ] **Step 6: Run the tests**

Run: `pnpm --filter mobile exec vitest run src/data/appointments`
Expected: PASS, the AP-01–AP-03 appointment tests included (fix any `toEqual` on a whole `Appointment` that now lacks `canceledAt`).

- [ ] **Step 7: Commit**

```bash
git add apps/mobile/src/data
git commit -m "AP-04: Cancel a diary appointment, safe to repeat"
```

---

### Task 3: Reminders and inbox follow a real cancel

Tests only: the code already behaves this way; these pin it through `cancel` instead of raw SQL.

**Files:**
- Modify: `apps/mobile/src/data/reminders/appointment-reminders.test.ts` (the cases at lines ~80 and ~99 that `UPDATE appointments SET status = 'CANCELED'`)
- Modify: `apps/mobile/src/data/inbox/inbox-appointment.test.ts` (`drops a pending snooze when the visit is canceled`, `refuses a snooze once the visit is canceled`, `opens as unavailable once the visit is canceled`)

**Interfaces:**
- Consumes: `appointments.cancel` (Task 2).

- [ ] **Step 1: Replace the raw-SQL cancels** with `await data.appointments.cancel({ id: v.id, version: v.version })` (inbox: `t.appointments.cancel({ id: appointment.id, version: appointment.version })`), keeping every assertion. Add to `appointment-reminders.test.ts`:
  - `cancel stops the pending reminder and adds none` — visit 48 h ahead, `pass()`, cancel, `pass()` → `rows(v.id)` states `['CANCELED']`, `pending(v.id)` empty.
  
  Add to `inbox-appointment.test.ts`:
  - `keeps a delivered reminder after the visit is canceled` — `firedAppointment()`, cancel, `inboxAt(AFTER).list()` still has the item, and `open(occ.id).source` is `{ available: false }`.

- [ ] **Step 2: Run**

Run: `pnpm --filter mobile exec vitest run src/data/reminders/appointment-reminders.test.ts src/data/inbox/inbox-appointment.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add apps/mobile/src/data/reminders/appointment-reminders.test.ts apps/mobile/src/data/inbox/inbox-appointment.test.ts
git commit -m "AP-04: Check reminders and the inbox after a real cancel"
```

---

### Task 4: Contract notes, decision, backlog, full check

**Files:**
- Modify: `apps/mobile/AGENTS.md` (new bullet after the `appointments.update` (AP-03) bullet)
- Modify: `docs/decisions.md` (new `2026-12-10` entry after the AP-03 entry)
- Modify: `docs/backlog.csv` (AP-03 → Done is already in the working tree; AP-04 → In Review; new `AP-04-APP` row after `AP-03-APP`)
- Add: `docs/superpowers/specs/2026-12-10-ap-04-cancel-appointment-design.md`, this plan

- [ ] **Step 1: AGENTS.md bullet** `appointments.cancel` (AP-04), in the style of the AP-03 bullet: signature; a Planned visit (Upcoming or Needs Update) becomes Canceled, no cutoff; show `APPOINTMENT_CANCELED_MESSAGE` verbatim on the confirmation, nothing is sent to the clinic; `reason` optional, up to 500 characters, blank = none; refusals in order (shape, `NOT_FOUND` incl. archived pet, already Canceled → the visit unchanged, Completed/Missed `CONFLICT` with the message, stale `CONFLICT`, reason `VALIDATION_FAILED`); a repeat or double tap returns the canceled visit, still disable the button; `canceledAt` for "Canceled on"; the visit is read-only afterwards and can't be reopened (record a new one); reminders need no call, a delivered one stays in the inbox and opens as unavailable; watch `['appointments', 'care_records', 'pets']`. Also add `canceledAt` to the AP-01 bullet's description of `get` if it lists fields.

- [ ] **Step 2: Decision entry**: "Canceling an appointment (AP-04), approved by the user with the design (`docs/superpowers/specs/2026-12-10-ap-04-cancel-appointment-design.md`). The user chose to derive "Canceled on" from `care_records.updated_at` (`canceledAt`), with no migration and no phone-only column. Our calls: version required, checked after an already-Canceled visit (repeat-safe); archived pet's visit is `NOT_FOUND`; Completed/Missed refused with their status; a reason over 500 characters is refused, blank means none; a delivered reminder stays in the inbox. The screens are `AP-04-APP`."

- [ ] **Step 3: Backlog**: `AP-04,...,In Review,...` and add
  `AP-04-APP,Cancel sheet and Canceled visit screen on the phone data layer,Task,AP,High,Proposed,AP-04 LOCAL-01,docs/spec/epics/AP.md`

- [ ] **Step 4: Full verification**

Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`
Expected: all pass (e2e needs the local Postgres from `compose.yaml`; if it isn't running, start it with `docker compose up -d db` or report that e2e was not run).

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/AGENTS.md docs/decisions.md docs/backlog.csv docs/superpowers/specs/2026-12-10-ap-04-cancel-appointment-design.md docs/superpowers/plans/2026-12-10-ap-04-cancel-appointment.md
git commit -m "AP-04: Document canceling appointments, mark AP-03 Done"
```

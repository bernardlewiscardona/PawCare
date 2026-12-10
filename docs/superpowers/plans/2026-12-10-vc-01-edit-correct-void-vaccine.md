# VC-01-EDIT Correct or Void a Vaccine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `vaccines.update` and `vaccines.void` correct or void an Active vaccine with the version
check, reopening the due date it closed in the same write; `vaccines.listForPet` gains
`includeVoided`.

**Architecture:** MR-04's pattern on the vaccine repository: `readEditableCareRecord` → voided /
stale `CONFLICT` → field rules → closure rules → warnings → conditional `UPDATE … WHERE version = ?`
plus `change_log`, all in one `db.write`. Due-date rows are inserted, moved or deleted with the
record; closures are cleared and set on `vaccine_due_items.fulfilled_by_vaccination_id`. The
reminder runner already reconciles after writes to these tables, so there is no reminder code. No
migration, no `@pawcare/core` change.

**Tech Stack:** TypeScript, SQLite (expo-sqlite / in-memory test driver), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-vc-01-edit-correct-void-vaccine-design.md` (approved
10 Dec 2026); story notes in `docs/spec/epics/MR.md` (MR-04) and `docs/spec/epics/VC.md` (VC-04
edge case).

## Global Constraints

- Error order for `update` and `void`: shape `VALIDATION_FAILED` → `NOT_FOUND` (malformed,
  unknown, another owner's, archived pet) → voided `CONFLICT` → stale `CONFLICT` (both with
  `details.current`) → field rules → closure rules (`VALIDATION_FAILED`; unknown due date
  `NOT_FOUND`) → `CONFIRMATION_REQUIRED`.
- Exact copy:
  - `CONFLICT_MESSAGE = 'This vaccine was changed elsewhere. Review the latest version and try again.'`
  - `VOIDED_MESSAGE = "This vaccine was voided and can't be changed."`
  - `CLOSED_DUE = 'A later vaccine closed this due date. Change that vaccine first.'` (on `nextDueOn`)
  - `OWN_DUE = "A vaccine can't close its own due date."` (on `fulfillsDueItemId`)
  - `CLOSES_LATER = 'This vaccine closes the due date of a vaccine given later. Change the date or which due date it closes.'` (on `administeredOn`)
  - `CLOSED_BY_EARLIER = "A later vaccine closed this vaccine's due date. Choose a date on or before it."` (on `administeredOn`)
  - VC-04's `ALREADY_CLOSED` / `NOT_BEFORE`, VC-01's warnings and core's date and reason messages
    are reused unchanged.
- `change_log` actions: `vaccination.updated` (changed field names), `vaccination.voided`
  (`['status', 'voidReason']`), `vaccination.due_reopened` and `vaccination.due_fulfilled` (on the
  due date's source, `['nextDue']`, the source's current version). Field names only, never values
  or the reason.
- `administeredOn` is written to `care_records.occurrence_date` in the same write.
- A due date closed by a later vaccine is never moved, cleared or reopened by editing the vaccine
  that owns it.
- Commits: `VC-01-EDIT: <imperative summary>`, repo git identity, no Claude trailers.
- Run mobile tests from `apps/mobile` with `pnpm exec vitest run <pattern>`. The test clock is
  `2026-11-24T08:00:00Z`, owner zone Asia/Manila (today `2026-11-24`).

## Review Focus

1. Moving a closure from one due date to another in one call: the old link must clear before the
   new one is set (`UNIQUE (owner_id, pet_id, fulfilled_by_vaccination_id)`), or the write throws —
   Task 3 test "moves the closure to another due date".
2. Changing the date and the closure together: the new closure is checked against the new date,
   and the old closure's date rule is skipped — Task 3 test "checks a new closure against the new
   date".
3. A vaccine edited to the same name and date as itself: the same-day warning must not fire on its
   own record — Task 2 test "doesn't warn about itself".
4. Clearing the next due date while a reminder for it is pending: the due row is gone, and the
   reminder source no longer wants it — Task 2 test "clearing the next due date drops its
   reminder".
5. Voiding a vaccine whose own due date a later vaccine closed: the closure stays, the later
   vaccine still reports `fulfills` — Task 1 test "keeps a later vaccine's closure of its own due
   date".

---

### Task 1: Void a vaccine, reopen what it closed, list voided

**Files:**

- Modify: `apps/mobile/src/data/types.ts` (new `VoidVaccinationInput`, `UpdateVaccinationInput`;
  `listForPet` query type)
- Modify: `apps/mobile/src/data/paging.ts` (receives the list parser)
- Modify: `apps/mobile/src/data/medical/medical-repository.ts` (imports it instead)
- Modify: `apps/mobile/src/data/vaccines/vaccine-input.ts`
- Modify: `apps/mobile/src/data/vaccines/vaccine-repository.ts`
- Create: `apps/mobile/src/data/vaccines/vaccine-void.test.ts`

**Interfaces:**

- Produces:
  - `interface VoidVaccinationInput { id: string; version: number; reason: string }` and
    `interface UpdateVaccinationInput { id; version; vaccineName?: string; administeredOn?: string;
    providerName?: string | null; batchLabel?: string | null; nextDueOn?: string | null;
    fulfillsDueItemId?: string | null; confirmSimilar?: boolean; confirmBeforeBirth?: boolean }`
    in `types.ts` (Task 2 and 3 implement the update).
  - `parseVoidableListQuery(query: { limit?; cursor?; includeVoided? }): { limit: number; cursor?:
    string; includeVoided: boolean }` in `paging.ts`: `parseMedicalListQuery` moved and renamed,
    unchanged behaviour.
  - `parseVoidVaccinationInput(input: unknown): VoidVaccinationInput` in `vaccine-input.ts`, as
    `parseVoidMedicalEventInput`.
  - In `vaccine-repository.ts`:
    - `readForChange(c, id, version): Promise<{ record: EditableCareRecord; current: Vaccination }>`
      (closure inside `createVaccineRepository`, as medical's) using `readEditableCareRecord(…,
      'VACCINE')`, `VOIDED_MESSAGE`, `CONFLICT_MESSAGE`.
    - `reopenClosedBy(c, deps, ownerId, vaccinationId, at): Promise<void>`: clears
      `fulfilled_by_vaccination_id` where it equals `vaccinationId`, bumps that due row's
      `version` and `updated_at`, and logs `vaccination.due_reopened` on its source; no row → does
      nothing.
  - `VaccineRepository.void(input: VoidVaccinationInput): Promise<Vaccination>` and
    `listForPet(petId, query?: { limit?; cursor?; includeVoided? })`.

- [ ] **Step 1: Write the failing tests** in `vaccine-void.test.ts`. Setup as
  `vaccine-fulfil.test.ts`: pet Mochi; `first` Rabies `2025-11-01`, next due `2026-11-01`; `later`
  closes `first`'s due date. Tests:
  - "voids with a reason": `at(LATER).void({ id, version: 1, reason: ' Wrong pet ' })` returns
    `status: 'VOIDED'`, `voidReason: 'Wrong pet'`, `voidedAt`/`updatedAt` = `LATER`, `version: 2`;
    `get` returns the same; one `vaccination.voided` log row with fields `["status","voidReason"]`
    and `entity_version` 2.
  - "reopens the due date it closed": void `later` → `get(first.id).nextDue` has
    `fulfilledByVaccinationId: null`, `overdue: true`; `listOpenDueItems` contains it again;
    `careDue.list({ petId })` has it as `VACCINE_DUE` in `OVERDUE`; a `vaccination.due_reopened`
    log row on `first.id` with fields `["nextDue"]`.
  - "keeps a later vaccine's closure of its own due date": void `first` → `get(later.id).fulfills`
    still equals `{ dueItemId, vaccinationId: first.id, dueOn: '2026-11-01' }`.
  - "its own due date leaves Care Due and the picker": a vaccine with due date `2026-12-20`,
    voided → not in `listOpenDueItems`, not in `careDue.list`, and `reminders.reconcile()` then
    `reminders.upcoming(10)` has no occurrence for it.
  - "refuses a reason that is empty or over 500 characters": `'  '` and `'x'.repeat(501)` →
    `VALIDATION_FAILED` `{ reason: ['Enter a reason of 1–500 characters.'] }`; nothing changed
    (snapshot of `care_records`, `vaccine_due_items`, `change_log`).
  - "refuses a voided or stale vaccine with the current record": second void with `version: 1` →
    `CONFLICT` with `details.current.status === 'VOIDED'` and message `VOIDED_MESSAGE`; a stale
    version on an Active one → `CONFLICT_MESSAGE`.
  - "hides another owner's, unknown, malformed and archived-pet vaccines": all `NOT_FOUND`
    (`addOtherOwnerPet` plus a raw insert, as the fulfil test; archive with a raw
    `UPDATE pets SET archived_at = ?`, as `medical-update.test.ts`).
  - "refuses a bad shape": missing `reason` → `REQUIRED`, `reason: 5` → `INVALID`, extra key →
    `NOT_ALLOWED`, missing version → `VERSION`.
  - "lists voided vaccines only when asked": `listForPet(petId)` omits it; `{ includeVoided: true }`
    includes it, same order; `{ includeVoided: 'yes' }` → `VALIDATION_FAILED` on `includeVoided`;
    a voided vaccine works as a cursor.

- [ ] **Step 2: Run to verify they fail.** Run: `pnpm exec vitest run vaccine-void`. Expected:
  FAIL (`void` is not a function; `includeVoided` ignored).

- [ ] **Step 3: Implement.** Move the list parser to `paging.ts` and import it in medical. Add the
  types, the parser, `readForChange`, `reopenClosedBy`, `void` (write tables
  `['care_records', 'vaccine_due_items', 'change_log']`; `normalizeVoidReason`; `voidCareRecord`;
  `0` changes → `CONFLICT`; then `reopenClosedBy`; then the `vaccination.voided` log; return the
  re-read record) and `listForPet`'s `includeVoided` (`r.status = 'ACTIVE'` only when false; the
  cursor lookup already ignores status). Update the interface doc comments.

- [ ] **Step 4: Run to verify they pass.** Run: `pnpm exec vitest run vaccine medical`. Expected:
  PASS, the existing vaccine and medical tests included.

- [ ] **Step 5: Commit.**

```bash
git add apps/mobile/src/data
git commit -m "VC-01-EDIT: Void a vaccine and reopen the due date it closed"
```

### Task 2: Correct a vaccine's fields and next due date

**Files:**

- Modify: `apps/mobile/src/data/vaccines/vaccine-input.ts`
- Modify: `apps/mobile/src/data/vaccines/vaccine-repository.ts`
- Create: `apps/mobile/src/data/vaccines/vaccine-update.test.ts`

**Interfaces:**

- Consumes: Task 1's `UpdateVaccinationInput`, `readForChange`.
- Produces:
  - `parseUpdateVaccinationInput(input: unknown): UpdateVaccinationInput`: allowed keys are
    `id`, `version` and every create key except `petId`; `vaccineName`/`administeredOn` strings;
    `providerName`, `batchLabel`, `nextDueOn`, `fulfillsDueItemId` string or `null`; flags
    boolean.
  - `VaccineRepository.update(input: UpdateVaccinationInput): Promise<Vaccination>`, with
    `fulfillsDueItemId` handled in Task 3 (this task treats it as unsent).
  - `checkWarnings` gains an optional `excludeId` (the record being edited) and runs each warning
    only when asked; `create` keeps its behaviour.

- [ ] **Step 1: Write the failing tests** in `vaccine-update.test.ts` (setup: Mochi born
  `2019-03-14`, `v` Rabies `2026-11-20`, provider `Dr Reyes`, batch `B-1`, next due `2027-11-20`):
  - "corrects every field": name `Rabies 3yr`, date `2026-11-19`, provider `null`, batch `B-2`,
    next due `2029-11-19` → the record shows them, `version: 2`, `updatedAt` = now; one
    `vaccination.updated` log with fields `["vaccineName","administeredOn","providerName",
    "batchLabel","nextDueOn"]`; `care_records.occurrence_date` is `2026-11-19`; the timeline entry
    for it has `date: '2026-11-19'` and title `Rabies 3yr`.
  - "returns the record unchanged when nothing changed": same values sent → equal to `v`, no log
    row; the same with a stale version → `CONFLICT`.
  - "keeps fields not sent": only `batchLabel` sent → name, date, provider, due unchanged.
  - "applies the field rules together": empty name, date `2026-11-25` (future), due `2026-01-01`
    (before date) → one `VALIDATION_FAILED` with `vaccineName`, `administeredOn` (only these two:
    the due-date rule waits for a valid date).
  - "checks the due date against a new administration date": only `administeredOn: '2027-12-01'`
    is future → future error; a second vaccine dated `2026-11-20` with due `2026-11-21`, its date
    moved to `2026-11-22` (sent alone) → `administeredOn: ["The next due date can't be before the vaccination date."]`.
  - "adds, moves and clears the next due date": from none → a row appears (`nextDue.dueOn`); moved
    → same `nextDue.id`, new `dueOn`, due row `version` 2; `null` → `nextDue: null` and the row is
    deleted.
  - "clearing the next due date drops its reminder": move the due date to `2026-12-20` and reconcile:
    `reminders.upcoming(10)` has an occurrence for `v`; clear it and reconcile → none for `v`.
  - "refuses changing or clearing a due date a later vaccine closed": a later vaccine closes `v`'s
    due date; `nextDueOn: '2028-01-01'` and `nextDueOn: null` → `{ nextDueOn: [CLOSED_DUE] }`;
    sending the same date is no change.
  - "warns about a same-day vaccine of the same name": another `Rabies 3yr` on `2026-11-19`;
    renaming and re-dating `v` to it → `CONFIRMATION_REQUIRED` on `vaccineName`; resend with
    `confirmSimilar: true` → saved.
  - "doesn't warn about itself": sending `v`'s own name with a provider change → saved, no
    warning.
  - "warns about a date before birth only when the date changes": date `2019-01-01` →
    `CONFIRMATION_REQUIRED` on `administeredOn`; with `confirmBeforeBirth` → saved; a later
    batch-only edit of that record → saved with no warning.
  - "refuses a voided, stale, unknown or archived-pet vaccine": as Task 1, for `update`.
  - "refuses a bad shape": `petId` → `NOT_ALLOWED`; `vaccineName: null` → `INVALID`;
    `nextDueOn: 5` → `INVALID`; `confirmSimilar: 'yes'` → `INVALID`.

- [ ] **Step 2: Run to verify they fail.** Run: `pnpm exec vitest run vaccine-update`. Expected:
  FAIL (`update` is not a function).

- [ ] **Step 3: Implement `update`** in `vaccine-repository.ts`, write tables
  `['care_records', 'vaccinations', 'vaccine_due_items', 'change_log']`. Merge sent values over the
  current record; run VC-01's rules on sent fields (date rule only if the date changes; due rule
  when either date changes or the due is sent); compute the changed field list from normalized
  values; refuse `CLOSED_DUE`; run the warnings (similar when name or date changed, excluding the
  record; before-birth when the date changed); nothing changed → return `current`. Then:
  conditional `care_records` update (`occurrence_date`, `version + 1`, `updated_at`; `0` changes →
  `CONFLICT`), `vaccinations` update, due row insert/update (`version + 1`, `updated_at`)/delete,
  the `vaccination.updated` log, re-read.

- [ ] **Step 4: Run to verify they pass.** Run: `pnpm exec vitest run vaccine`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add apps/mobile/src/data/vaccines
git commit -m "VC-01-EDIT: Correct a vaccine and its next due date"
```

### Task 3: Change which due date a vaccine closes, and docs

**Files:**

- Modify: `apps/mobile/src/data/vaccines/vaccine-repository.ts`
- Create: `apps/mobile/src/data/vaccines/vaccine-update-closure.test.ts`
- Modify: `apps/mobile/AGENTS.md` (the `vaccines.*` bullets), `docs/decisions.md` (a 10 Dec 2026
  VC-01-EDIT entry after MR-03-AP's), `docs/backlog.csv` (add
  `VC-01-EDIT-APP,Vaccine edit and void screens on the phone data layer,Task,VC,High,Proposed,VC-01-EDIT LOCAL-01,docs/spec/epics/VC.md`
  after VC-01-EDIT; VC-01-EDIT → In Review)

**Interfaces:**

- Consumes: Task 1's `reopenClosedBy`; Task 2's `update`; VC-04's `checkFulfilledItem(c, ownerId,
  petId, itemId, administeredOn)`.
- Produces: `update` handles `fulfillsDueItemId` and the two date-vs-closure rules.

- [ ] **Step 1: Write the failing tests** in `vaccine-update-closure.test.ts` (setup: `a` Rabies
  `2025-11-01` due `2026-11-01`; `b` DHPP `2025-12-01` due `2026-12-01`; `v` Rabies `2026-11-20`
  closing `a`'s due date):
  - "reopens the due date with null": `fulfillsDueItemId: null` → `v.fulfills` null, `a`'s due
    open and Overdue; logs `vaccination.updated` (`["fulfillsDueItemId"]`) and
    `vaccination.due_reopened` on `a`.
  - "moves the closure to another due date": `fulfillsDueItemId: <b's due>` → `v.fulfills` is
    `b`'s; `a`'s open again; logs `due_reopened` on `a` and `due_fulfilled` on `b`.
  - "closes a due date when it closed none": a vaccine without a closure gains one.
  - "sending the same closure is no change": no version bump, no log.
  - "applies VC-04's checks": a closed due date → `ALREADY_CLOSED`; a source given after `v` →
    `NOT_BEFORE`; unknown, malformed and another pet's → `NOT_FOUND`; a voided source → `NOT_FOUND`.
  - "refuses its own due date": `v` with its own due date, `fulfillsDueItemId` = it →
    `{ fulfillsDueItemId: [OWN_DUE] }`, nothing changed.
  - "refuses a date before the due date it closes": `v.administeredOn: '2025-10-01'` →
    `{ administeredOn: [CLOSES_LATER] }`.
  - "checks a new closure against the new date": `administeredOn: '2025-10-01'` with
    `fulfillsDueItemId: null` → saved; with `b`'s due → `NOT_BEFORE`.
  - "refuses a date after the vaccine that closed its due date": `a.administeredOn: '2026-11-21'`
    (after `v`) → `{ administeredOn: [CLOSED_BY_EARLIER] }`; `'2026-11-20'` (same day) → saved.
  - "rolls back everything when a step fails": a closure change plus a future date → nothing
    changed (snapshot).

- [ ] **Step 2: Run to verify they fail.** Run: `pnpm exec vitest run vaccine-update-closure`.
  Expected: FAIL (`fulfillsDueItemId` ignored; date rules missing).

- [ ] **Step 3: Implement** in `update`, after the field rules and `CLOSED_DUE`: a changed
  `fulfillsDueItemId` that is a string → `OWN_DUE` if it is the record's own due row, else
  `checkFulfilledItem` with the merged date; unchanged closure and a changed date →
  `CLOSES_LATER` if its source's `administered_on` is after the new date; own due closed by a
  vaccine given before the new date → `CLOSED_BY_EARLIER`. Writing: `reopenClosedBy` first, then
  set the new link (`changes !== 1` → `NOT_FOUND`, as create), then log `due_fulfilled` on its
  source.

- [ ] **Step 4: Run to verify they pass.** Run: `pnpm exec vitest run vaccine`. Expected: PASS.

- [ ] **Step 5: Docs.** `AGENTS.md`: `vaccines.update`, `vaccines.void` and `includeVoided` (error
  order, `null` clears, closure rules, watch list unchanged, `VC-01-EDIT-APP` for screens).
  `decisions.md`: the design's decisions (option (a), closed due dates locked, clearing deletes the
  row, void keeps later closures, own-due refusal, no reminder code). Backlog as listed above.

- [ ] **Step 6: Full check.** Run from the repo root:
  `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then
  `docker compose exec -T api pnpm --filter api test:e2e`. Expected: all green.

- [ ] **Step 7: Commit.**

```bash
git add apps/mobile docs
git commit -m "VC-01-EDIT: Change which due date a vaccine closes and document corrections"
```

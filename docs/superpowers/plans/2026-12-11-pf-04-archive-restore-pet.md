# PF-04 Archive and Restore a Pet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can archive a pet (blocked by any Planned visit), restore it with its reminders still
off, and turn the pet's reminders back on with one explicit action.

**Architecture:** Three methods on the existing `PetRepository` plus `pets.list({ archived })` and a
derived `Pet.remindersOff`. Archive flags the pet's reminder schedules (and creates flagged ones for
sources that can still remind but have none) in its own write; the existing reminder pass turns
waiting reminders into `SUPPRESSED`. `resumeReminders` mirrors `customReminders.setEnabled`'s
recreate-after-restore for every flagged schedule of the pet. SQL helpers live in a new
`pets/pet-archive.ts`. No migration.

**Tech Stack:** TypeScript, SQLite (SQLCipher on device, `node:sqlite` in tests), Vitest,
`@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-11-pf-04-archive-restore-pet-design.md` (approved 11 Dec
2026). Story: `docs/spec/epics/PF.md` PF-04.

## Global Constraints

- Run from the repo root. Mobile tests: `pnpm --filter mobile exec vitest run <path>`. After editing
  `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests or typecheck see it.
- Commits: `PF-04: <imperative summary>`, repo git identity, **no Claude attribution or trailers**.
- Don't change `apps/api` (parked). Adding a code to `@pawcare/core`'s `ErrorCode` is allowed.
- No migration: `pets.archived_at`, `pets.version`, `reminder_schedules.suppressed_by_archive` exist.
- Every write reads the clock once (`deps.now()`), and every mutation writes its `change_log` row in
  the same transaction, field names only.
- Inaccessible (unknown, malformed, another owner's) → `NOT_FOUND`, nothing written.
- Exact copy:
  - Blocked: `This pet has planned visits. Record what happened or cancel them, then archive the pet.`
  - Stale: `This pet was changed elsewhere. Review the latest version and try again.` (existing
    `CONFLICT_MESSAGE` in `pet-repository.ts`)
- Change-log actions (entity `pet`): `pet.archived` fields `["archivedAt"]`; `pet.restored` fields
  `["archivedAt"]`; `pet.reminders_resumed` fields `["remindersOff"]`.
- "Can still remind" (design §Sources that can still remind), status only, no dates:
  vaccination `ACTIVE` with an unfulfilled due item; prescription `ACTIVE`, `FIXED_DAILY`,
  `stopped_at IS NULL`; custom reminder `enabled = 1`. Appointments never.
- Test clock (Manila, UTC+8): `FIRST = 2026-12-03T02:00:00.000Z` (10:00, 3 Dec),
  `NOW = 2026-12-05T02:00:00.000Z` (10:00, 5 Dec), `LATER = 2026-12-10T02:00:00.000Z`.

## Review Focus

1. Archive → restore → resume → archive again → restore → resume: the second archive must flag the
   schedules the first resume cleared, and the second resume gives `schedule_version` 3. (Task 3)
2. Planned visits of **another** pet never block this pet's archive. (Task 1)
3. A blocking visit entered in another zone (e.g. `Asia/Tokyo`) is listed with its own zone's local
   date and time, not the owner's. (Task 1)
4. Selection after a restore: archive never rewrites `pet_selection`, so a restored pet that was the
   stored selection is selected again; one that wasn't stays unselected. Pin both. (The design's "the
   restored pet isn't selected" means it isn't *newly* selected; its "selected() keeps its existing
   rule" governs.) (Task 1)
5. Another owner's pet with a matching `version`: archive, restore and resumeReminders are
   `NOT_FOUND` and write nothing (no `change_log` row, no schedule change). (Tasks 1 and 3)

---

### Task 1: Archive and restore a pet

**Files:**
- Modify: `packages/core/src/errors.ts` (add `ARCHIVE_BLOCKED`)
- Modify: `apps/mobile/src/data/errors.ts` (add `archiveBlocked`)
- Modify: `apps/mobile/src/data/types.ts` (`ArchivePetInput`, `RestorePetInput`, `ArchiveBlockingVisit`, `PetListQuery`)
- Modify: `apps/mobile/src/data/index.ts` (export the new types)
- Modify: `apps/mobile/src/data/pets/pet-input.ts` (`parsePetVersionInput`)
- Create: `apps/mobile/src/data/pets/pet-archive.ts` (`readBlockingVisits`)
- Modify: `apps/mobile/src/data/pets/pet-repository.ts` (`archive`, `restore`, `list({ archived })`)
- Create: `apps/mobile/src/data/pets/archive-fixture.ts` (tests only)
- Test: `apps/mobile/src/data/pets/pet-archive.test.ts`

**Interfaces:**
- Produces:
  - `ErrorCode.ARCHIVE_BLOCKED = 'ARCHIVE_BLOCKED'` (doc comment: `details.appointments` lists the
    Planned visits that block a pet's archive).
  - `archiveBlocked(appointments: ArchiveBlockingVisit[]): DataError` with the exact blocked message
    and `details = { appointments }`.
  - `interface ArchivePetInput { id: string; version: number }`; `type RestorePetInput = ArchivePetInput`.
  - `interface ArchiveBlockingVisit { id: string; title: string; localStartDate: string;
    localStartTime: string; timeZone: string; needsUpdate: boolean }`.
  - `interface PetListQuery { archived?: boolean; limit?: number; cursor?: string }`.
  - `parsePetVersionInput(input: unknown): ArchivePetInput` (same checks and errors as
    `checkIdAndVersion`; unknown keys rejected like `parseUpdatePetInput`).
  - `readBlockingVisits(c: SqlConnection, ownerId: string, petId: string, now: Date): Promise<ArchiveBlockingVisit[]>`:
    every `PLANNED` visit of the pet, `ORDER BY starts_at_utc, id`, local date/time in the visit's
    own `time_zone` (reuse how `AppointmentOverlap` is built), `needsUpdate = starts_at_utc <= now`.
  - `PetRepository.archive(input: ArchivePetInput): Promise<Pet>`,
    `restore(input: RestorePetInput): Promise<Pet>`, `list(query?: PetListQuery): Promise<PetPage>`.
  - `archive-fixture.ts` `setup()` returns `{ ...openReadyTestData({ now: FIRST }), pet, petsAt(iso = NOW),
    remindersAt(iso = NOW), appointmentsAt(iso = FIRST), visit(over?), changeLog(), failure }`, and
    exports `FIRST`, `NOW`, `LATER`, `BLOCKED`, `STALE`. `visit` creates a visit for `pet` at
    `FIRST` (default `startDate '2026-12-20'`, `startTime '09:00'`, `timeZone 'Asia/Manila'`,
    `durationMinutes 30`, `title 'Check-up'`, `providerName 'Dr Reyes'`).

- [ ] **Step 1: Write the failing tests in `pet-archive.test.ts`**

```ts
describe('pets.archive', () => {
  it('archives a pet with no Planned visits and keeps its history readable', async () => {
    // medical event + vaccination for pet; archive at NOW
    const archived = await petsAt().archive({ id: pet.id, version: pet.version });
    expect(archived).toMatchObject({ archivedAt: NOW, version: pet.version + 1 });
    expect((await petsAt().list()).data.map((p) => p.id)).not.toContain(pet.id);
    expect((await petsAt().list({ archived: true })).data.map((p) => p.id)).toEqual([pet.id]);
    expect(await petsAt().selected()).toBeNull();
    expect((await timeline.list({ petId: pet.id })).data).toHaveLength(2);
    expect(await changeLog()).toContainEqual(
      expect.objectContaining({ action: 'pet.archived', entity_id: pet.id, fields: '["archivedAt"]' }),
    );
  });
  it('is blocked by an upcoming Planned visit and writes nothing', async () => {
    const v = await visit(); // 20 Dec 09:00 Manila
    const e = await failure(petsAt().archive({ id: pet.id, version: pet.version }));
    expect(e.code).toBe('ARCHIVE_BLOCKED');
    expect(e.message).toBe(BLOCKED);
    expect(e.details).toEqual({ appointments: [{ id: v.id, title: 'Check-up',
      localStartDate: '2026-12-20', localStartTime: '09:00', timeZone: 'Asia/Manila', needsUpdate: false }] });
    expect((await petsAt().get(pet.id)).archivedAt).toBeNull();
  });
  it('is blocked by a past Planned visit (Needs Update, D-ERD-2)', ...); // visit({ startDate: '2026-12-04' }) → needsUpdate: true
  it('lists several blocking visits by start, then id', ...);
  it('lists a visit entered in another zone in that zone', ...); // timeZone 'Asia/Tokyo', 09:00 local stays '09:00'
  it('is not blocked by Completed, Missed or Canceled visits', ...); // recordOutcome at NOW / cancel
  it("is not blocked by another pet's Planned visit", ...);
  it('returns an already archived pet unchanged, whatever the version', ...);
  it('refuses a stale version with the current pet', ...); // code CONFLICT, message STALE, details.current
  it("is NOT_FOUND for unknown, malformed and another owner's pets, writing nothing", ...);
  it('is VALIDATION_FAILED for a missing version', ...);
  it('makes a later visit create for the pet NOT_FOUND', ...);
});

describe('pets.restore', () => {
  it('restores an archived pet to the active list', ...); // archivedAt null, version +1, pet.restored logged
  it('returns an active pet unchanged, whatever the version', ...);
  it('refuses a stale version with the current pet', ...);
  it("is NOT_FOUND for unknown, malformed and another owner's pets, writing nothing", ...);
  it('selects a restored pet again only if it was the stored selection', ...); // Review Focus 4
});

describe('pets.list({ archived })', () => {
  it('pages archived pets by id like the active list', ...); // limit 1, nextCursor
});
```

- [ ] **Step 2: Run to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/pets/pet-archive.test.ts`
Expected: FAIL (`archive is not a function`, missing exports).

- [ ] **Step 3: Implement**

Core code first, then `pnpm --filter @pawcare/core build`. In `pet-repository.ts`:
- `archive`: `db.write(['pets', 'appointments', 'reminder_schedules', 'change_log'], …)` (declaring
  `reminder_schedules` now keeps Task 2's write list unchanged). Order: parse → read the owner's pet
  by id, archived or not (`NOT_FOUND`) → already archived: return it → stale: `conflict` →
  `readBlockingVisits` non-empty: `archiveBlocked` → conditional `UPDATE … WHERE version = ? AND
  archived_at IS NULL` → `recordChange`.
- `restore`: `db.write(['pets', 'change_log'], …)`, mirrored.
- `list`: `archived === true` switches the filter to `archived_at IS NOT NULL`; validate `archived`
  is a boolean when present (`VALIDATION_FAILED` on `archived`).

- [ ] **Step 4: Run to see them pass, then the pets folder**

Run: `pnpm --filter mobile exec vitest run src/data/pets`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/errors.ts apps/mobile/src/data
git commit -m "PF-04: Archive and restore a pet, blocked by Planned visits"
```

### Task 2: Archiving turns the pet's reminders off; `remindersOff`

**Files:**
- Modify: `apps/mobile/src/data/pets/pet-archive.ts` (`suppressPetReminders`, `REMINDERS_OFF_SQL`)
- Modify: `apps/mobile/src/data/pets/pet-fields.ts` (`PetRow.reminders_off`, `toPet`)
- Modify: `apps/mobile/src/data/pets/pet-repository.ts` (every pet read selects `reminders_off`; archive calls `suppressPetReminders`)
- Modify: `apps/mobile/src/data/types.ts` (`Pet.remindersOff`)
- Test: `apps/mobile/src/data/pets/pet-archive-reminders.test.ts`

**Interfaces:**
- Consumes: Task 1's `archive`, `restore`, fixture.
- Produces:
  - `Pet.remindersOff: boolean` (doc: true while a reminder of the pet is off because of an archive
    and its source can still remind; offer "Turn reminders back on" when the pet is active).
  - `suppressPetReminders(c: SqlConnection, deps: DataDeps, ownerId: string, petId: string, at: string): Promise<void>`:
    (1) `UPDATE reminder_schedules SET suppressed_by_archive = 1, version = version + 1,
    updated_at = ?` for the pet's schedules with the flag `0` (source via `care_records.pet_id` or
    `custom_reminders.pet_id`); (2) `INSERT` a schedule (`deps.newId()`, `schedule_version 1`,
    `enabled 1`, `suppressed_by_archive 1`) for each source of the pet that can still remind and has
    no schedule (care sources set `care_record_id` + `care_record_kind`; custom sets
    `custom_reminder_id`).
  - `REMINDERS_OFF_SQL`: an SQL expression over alias `p` (the pet), `EXISTS` a flagged schedule
    whose source can still remind. Every pet `SELECT` in `pet-repository.ts` becomes
    `SELECT p.*, ${REMINDERS_OFF_SQL} AS reminders_off FROM pets p …`.

- [ ] **Step 1: Write the failing tests**

```ts
describe('archive turns reminders off', () => {
  it('flags every schedule of the pet, including one with nothing waiting', ...);
  // vaccination nextDueOn '2026-12-15' + prescription (FIXED_DAILY 08:00, 20:00, startsOn '2026-12-01')
  // + appointment completed + custom reminder; reconcile at FIRST; archive at NOW;
  // every reminder_schedules row of the pet has suppressed_by_archive = 1.
  it('suppresses waiting vaccine, dose and custom reminders on the next pass', ...);
  // after remindersAt(NOW).reconcile(): no PENDING occurrence of the pet's schedules; the earlier
  // PENDING ones are SUPPRESSED. Appointments can't have a waiting reminder here: only Planned visits
  // remind, and a Planned visit blocks the archive (the design's "all four kinds" can't occur; the
  // appointment schedule is only checked as flagged, in the test above).
  it('creates a flagged schedule for a prescription that has no doses yet', ...);
  // startsOn '2026-12-25' (beyond 14 days at FIRST); archive; restore at LATER; reconcile at LATER:
  // its schedule exists with suppressed_by_archive = 1 and has no occurrences
  it('creates no schedule for a voided vaccination or a stopped prescription', ...);
  it('keeps reminders off after a restore, across passes', ...); // restore + reconcile at NOW and LATER: no PENDING rows
  it('brings future doses back after a restore', ...); // doses.listForPrescription has doses after LATER
  it('hides the pet from the inbox and Care Due but keeps doses.listForPrescription', ...);
});

describe('pet.remindersOff', () => {
  it('is false for a pet never archived', ...);
  it('is true once archived and after restore while a source can still remind', ...);
  it('is false after restore when every source is dead', ...); // void the vaccination after restore
  it('is returned by get, list, selected and select', ...);
});
```

- [ ] **Step 2: Run to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/pets/pet-archive-reminders.test.ts`
Expected: FAIL (schedules not flagged; `remindersOff` undefined).

- [ ] **Step 3: Implement** `suppressPetReminders` (called in `archive` right after the `pets`
  UPDATE), `REMINDERS_OFF_SQL`, the pet reads and `toPet`. Existing pet tests that compare whole
  `Pet` objects gain `remindersOff: false`.

- [ ] **Step 4: Run to see them pass, then the whole mobile suite**

Run: `pnpm --filter mobile exec vitest run src/data/pets && pnpm --filter mobile test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/data
git commit -m "PF-04: Archiving turns the pet's reminders off until the owner turns them on"
```

### Task 3: Turn reminders back on; docs and backlog

**Files:**
- Modify: `apps/mobile/src/data/pets/pet-archive.ts` (`resumePetReminders`)
- Modify: `apps/mobile/src/data/pets/pet-repository.ts` (`resumeReminders`)
- Test: `apps/mobile/src/data/pets/pet-resume-reminders.test.ts`
- Modify: `apps/mobile/src/lib/reminder-runner.test.ts` (one test)
- Modify: `apps/mobile/AGENTS.md`, `docs/decisions.md`, `docs/backlog.csv`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `PetRepository.resumeReminders(id: string): Promise<Pet>`.
  - `resumePetReminders(c: SqlConnection, ownerId: string, petId: string, at: string): Promise<number>`
    (number of schedules turned back on). Per flagged schedule of the pet: `suppressed_by_archive = 0,
    schedule_version + 1, version + 1, updated_at`; its `SUPPRESSED` occurrences → `CANCELED`:
    all of them for `VACCINE` and `PRESCRIPTION` schedules, only `trigger_at_utc > at` for custom ones.

- [ ] **Step 1: Write the failing tests**

```ts
describe('pets.resumeReminders', () => {
  it('turns every flagged schedule back on as a new schedule version', ...);
  it('declares pets in its write, so the reminder runner starts a pass', ...);
  // const seen: string[][] = []; db.subscribe((t) => seen.push([...t])); resume;
  // expect(seen.at(-1)).toEqual(expect.arrayContaining(['pets', 'reminder_schedules']))
  it('gives a vaccine reminder that passed during the archive when the due date is ahead', ...);
  // nextDueOn '2026-12-15' (reminder 8 Dec 09:00 Manila); reconcile FIRST; archive NOW; reconcile NOW;
  // restore + resume + reconcile at LATER: a non-CANCELED occurrence in schedule_version 2, trigger <= LATER
  it('delivers no past dose and no past custom alert', ...);
  it("leaves a custom reminder the owner switched off, off", ...);
  it('creates future reminders only on the next pass', ...);
  it('logs pet.reminders_resumed once and returns remindersOff false', ...);
  it('is a no-op with nothing flagged (no change_log row)', ...);
  it("is NOT_FOUND for an archived, unknown, malformed or another owner's pet, writing nothing", ...);
  it('survives archive → restore → resume twice (schedule_version 3)', ...); // Review Focus 1
});
```

In `reminder-runner.test.ts`: `it('runs for a write declaring pets with reminder schedules (resume)')`
— emit `'pets', 'reminder_schedules', 'reminder_occurrences', 'change_log'` → one run. (It may pass
at once: the runner already treats `pets` as watched; it pins the contract the resume relies on.)

- [ ] **Step 2: Run to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/pets/pet-resume-reminders.test.ts src/lib/reminder-runner.test.ts`
Expected: the resume tests FAIL (`resumeReminders is not a function`).

- [ ] **Step 3: Implement** `resumeReminders`:
  `db.write(['pets', 'reminder_schedules', 'reminder_occurrences', 'change_log'], …)`; read the active
  pet (`NOT_FOUND` otherwise); `resumePetReminders`; if it returned 0, return the pet without a
  change-log row; else `recordChange` (`entity_version` = the pet's version, unchanged) and return the
  re-read pet.

- [ ] **Step 4: Docs**
  - `apps/mobile/AGENTS.md`: a PF-04 bullet beside the pets bullets: `archive`, `restore`,
    `resumeReminders`, `list({ archived: true })`, `remindersOff`, `ARCHIVE_BLOCKED` with
    `details.appointments` (link each to the visit; `needsUpdate` ones go to the outcome sheet), and
    watch `['pets', 'reminder_schedules']` where `remindersOff` shows.
  - `docs/decisions.md`: a 2026-12-11 PF-04 entry: one per-pet "Turn reminders back on"; no archive
    reason; a prescription isn't stopped by an archive; the archive creates flagged schedules for
    live sources; vaccine reminders that passed during the archive arrive late on resume.
  - `docs/backlog.csv`: PF-04 → `In Review`; add after PF-04:
    `PF-04-APP,"Archive, restore and turn-reminders-on screens on the phone data layer",Task,PF,Medium,Proposed,PF-04 LOCAL-01,docs/spec/epics/PF.md`.

- [ ] **Step 5: Full check**

Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, then
`docker compose exec -T api pnpm --filter api test:e2e`.
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/mobile docs
git commit -m "PF-04: Turn a pet's reminders back on after a restore"
```

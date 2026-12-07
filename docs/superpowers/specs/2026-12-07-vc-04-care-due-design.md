# VC-04 — Review upcoming and overdue care

Date: 7 Dec 2026 · Status: approved 7 Dec 2026 · Ticket: VC-04 · Branch: `VC-04-review-care-due`
· Spec: `docs/spec/epics/VC.md` (VC-04; VC-01 and VC-03 for context), `docs/design/erd-and-flows.md`
(VACCINE_DUE_ITEMS, D-ERD-3), VC-03 design `docs/superpowers/specs/2026-12-05-vc-03-log-dose-stop-design.md`
(dose checklist, which doses are listed), `docs/decisions.md` (5 Dec 2026 VC-03 and RM-02-RX entries)

## Intent

The owner wants one place that says what care needs attention across all their pets, so they can
put first things first: vaccines that are overdue or coming up, and medication doses that are due
today or were missed. When a booster is given, the owner says which earlier due date it settles,
and that due date leaves the list. Nothing is inferred: a due date exists only because the owner
entered it, and a due date closes only because the owner picked it.

## Goals

- A Care Due list for the data layer (`careDue.list`), across every pet that isn't archived, with
  an optional single-pet filter, in three groups: **Overdue**, **Due today**, **Next 30 days**.
- Overdue doses shown as **one row per prescription** with a count and the oldest dose (chosen by
  the user, 7 Dec 2026), linking to that prescription's VC-03 checklist.
- Recording a vaccine can close one earlier, open due item for the same pet, in the same write
  (`vaccines.create` gains `fulfillsDueItemId`).
- A picker source for that choice: `vaccines.listOpenDueItems(petId)`.
- A vaccination shows when its due date was closed, and a closed due date is no longer Overdue.

## Non-goals

- Reopening a due item when the vaccine that closed it is corrected or voided (spec edge case).
  Vaccines can't be corrected or voided yet (MR-04 covers medical events only); that arrives with
  a new linked task `VC-01-EDIT`, which must reopen the item in the same write and let the
  reminder pass regenerate only future alerts.
- Doses beyond today: dose records exist only 14 days ahead (RM-02-RX), and 30 days of daily doses
  would bury the vaccines. Care Due lists today's doses; the prescription's own screen shows more.
- Unlogged doses of Stopped or Ended prescriptions (chosen by the user, 7 Dec 2026): they leave
  Care Due once the treatment is over and stay in its VC-03 checklist, where they can still be
  logged.
- As needed and Manual prescriptions: they have no dose records, so they never appear.
- Appointments (`AP-*`), supplies (`IN-*`) and custom reminders (`RM-03`) in Care Due: the spec
  scopes VC-04 to vaccines and doses.
- Screens: the Care Due screen and the due-item picker on the vaccine form are `VC-04-APP` (new).
- Logging a dose from Care Due: the screen calls the existing `doses.log`; no new write.

## Anti-goals

- **No inference.** A vaccine with the same name never closes a due item; the picker may list
  items but never pre-selects one. No interval is ever suggested.
- **No silent hiding.** Every overdue dose of a current treatment is counted; grouping must not
  drop any.
- **No clinical framing.** Overdue is a date fact ("Was due 2 Dec"), not advice ("give it now").

## Approaches

1. **A `careDue` reader in the data layer (chosen).** SQL fetches the candidates per source (open
   due items, valid unlogged doses of Active prescriptions); TypeScript classifies each into a
   group with rules from `@pawcare/core`, groups overdue doses by prescription, sorts and pages.
   Testable through the contract; the rules sit next to the other date rules.
2. **One SQL query that classifies and pages.** Rejected: a dose's "today" depends on its
   prescription's zone, and SQLite has no zone arithmetic.
3. **Build the list on the screen from `vaccines.listForPet` and `doses.listForPrescription`.**
   Rejected: one query per pet and per prescription, and the rules would live in the UI where the
   data contract can't test them.

Closing a due item: **inside `vaccines.create`** (chosen), because the spec requires the new
administration and the closure to be atomic. A separate "fulfil" call after saving can't be.

The user handed the how to Claude ("go with your pick"); these are Claude's calls.

## Design

No migration: `vaccine_due_items.fulfilled_by_vaccination_id` and its unique composite key have
existed since 0004 (VC-01), and `change_log` already accepts `care_record` entries.

### Shared rules (`@pawcare/core`)

- `CARE_DUE_WINDOW_DAYS = 30`.
- `CareDueGroup = 'OVERDUE' | 'TODAY' | 'UPCOMING'`.
- `vaccineDueGroup(dueOn, today): CareDueGroup | null`: before today → OVERDUE; equal → TODAY;
  up to `addDays(today, 30)` inclusive → UPCOMING; later → `null` (not listed).
- `isDoseOverdue(scheduledAt, now): boolean`: `now` strictly after the scheduled instant. At the
  instant itself the dose is due, not overdue (spec: "only after its scheduled instant"). The
  demo store's one-hour "Due now" grace (`src/lib/derive.ts`) is not carried over; the screen may
  still label a just-passed dose however `VC-04-APP` decides, but the data says Overdue.

### Contract (`src/data/index.ts`, types)

```ts
type CareDueItem =
  | {
      kind: 'VACCINE_DUE';
      id: string;              // the due item id
      group: CareDueGroup;
      petId: string; petName: string;
      vaccinationId: string;   // the record that set the due date (source link)
      vaccineName: string;
      dueOn: string;           // YYYY-MM-DD
    }
  | {
      kind: 'DOSE';            // a dose later today that hasn't reached its time
      id: string;              // the dose id (for doses.log)
      group: 'TODAY';
      petId: string; petName: string;
      prescriptionId: string; medicationName: string;
      scheduledAt: string;     // ISO UTC
      timeZone: string;        // the prescription's zone, for display
    }
  | {
      kind: 'OVERDUE_DOSES';   // every overdue dose of one prescription
      id: string;              // the prescription id
      group: 'OVERDUE';
      petId: string; petName: string;
      prescriptionId: string; medicationName: string;
      count: number;           // >= 1
      oldestScheduledAt: string;
      timeZone: string;
    };

interface CareDuePage { data: CareDueItem[]; nextCursor: string | null }

interface CareDueRepository {
  list(query?: { petId?: string; limit?: number; cursor?: string }): Promise<CareDuePage>;
}

interface OpenDueItem {
  id: string; vaccinationId: string; vaccineName: string;
  administeredOn: string; dueOn: string; overdue: boolean;
}
// VaccineRepository gains:
listOpenDueItems(petId: string): Promise<OpenDueItem[]>;
// CreateVaccinationInput gains:
fulfillsDueItemId?: string;
// Vaccination gains / changes:
nextDue: { id; dueOn; overdue; fulfilledByVaccinationId: string | null } | null;
fulfills: { dueItemId: string; vaccinationId: string; dueOn: string } | null;
```

`PawCareData.careDue` is wired in `open.ts` and `testing/test-data.ts` like the other
repositories. `CareDueItem`, `CareDueGroup`, `CareDuePage` and `OpenDueItem` are exported from
`index.ts`.

### What Care Due lists (`careDue.list`)

Common filters: `owner_id` scope; pet not archived; care record `status = 'ACTIVE'`. A `petId`
that's unknown or another owner's → `NOT_FOUND`. An archived pet of this owner is accepted, as in
the other pet-scoped lists, and returns an empty page: Care Due never shows archived pets
(Claude's call: one rule for every pet filter, and nothing to leak about a pet the owner owns).

- **Vaccine due items:** `fulfilled_by_vaccination_id IS NULL` and `vaccineDueGroup(due_on,
  ownerToday)` not `null`. "Today" is the owner's zone (date-only facts follow the owner, like
  `Vaccination.nextDue.overdue`). Every open item is listed, including several for the same
  vaccine name (spec: "multiple schedules for the same vaccine"); an item with no future due date
  simply isn't there.
- **Doses:** valid (`invalidated_at IS NULL`) and unlogged (no `dose_logs` row), of a prescription
  whose lifecycle is **ACTIVE** (`prescriptionLifecycle` with today in the prescription's zone;
  this excludes Planned, Ended and Stopped) on a `FIXED_DAILY` schedule.
  - `scheduled_at_utc < now` → counted in that prescription's `OVERDUE_DOSES` row (every such
    dose since the treatment started, not just recent ones).
  - otherwise, on today in the prescription's zone → a `DOSE` row (`TODAY`).
  - later days → not listed.

**Order:** OVERDUE, then TODAY, then UPCOMING. Within a group, by local date then local time:
a vaccine's date is `due_on` at the start of the day; a dose row uses its (oldest unlogged)
scheduled instant in the prescription's zone, so an `OVERDUE_DOSES` row moves down when its
oldest dose is logged. So in Overdue the oldest comes first, and on the same day a
vaccine comes before a dose. Ties: kind (`VACCINE_DUE`, `OVERDUE_DOSES`, `DOSE`), then `id`.

**Paging:** default 20, max 100 (`parsePageQuery`). The cursor is the last item's `id` (all are
UUIDv7, from different tables). The next page starts after where that item sorts in a freshly
built list; if it's no longer in the list (logged, fulfilled, or a `DOSE` row whose time passed so
it joined its prescription's `OVERDUE_DOSES` row), `VALIDATION_FAILED` on `cursor` with the usual
message, as other lists do when their cursor row is gone. Claude's call: the list is clock-driven
and small, the app re-reads it from the first page whenever a watched table changes or the screen
regains focus, and a composite position cursor would break the UUID cursor rule every other list
follows. The list is small (open due items within 30 days, one row per current prescription,
today's doses), so building it whole and slicing is fine.

**Freshness:** the list depends on the clock. `apps/mobile/AGENTS.md` tells the app to watch
`['vaccine_due_items', 'vaccinations', 'dose_occurrences', 'dose_logs', 'prescriptions',
'care_records', 'pets', 'owners']` and re-read on focus; whether it also re-reads on a timer while
open is `VC-04-APP`'s call. Today's dose rows exist once the reminder pass has run today (it runs
at app start); the list never generates doses itself.

### Closing a due item (`vaccines.create` with `fulfillsDueItemId`)

Shape: `fulfillsDueItemId` optional string; a non-string → `VALIDATION_FAILED` on it; a string that isn't a UUID →
`NOT_FOUND` (malformed ids are unknown ids, as in VC-03). Checked after the field rules and before the warnings, in the same write as the insert;
the write's table list already includes `vaccine_due_items`. Every call re-checks everything: a
second submit after a "Save anyway?" warning (`confirmSimilar`, `confirmBeforeBirth`) runs all
checks again in its own write, and nothing is held between the two calls (writes are serialized,
so a closure made in between is caught by check 2).

1. The item must belong to this owner and the **same pet**, and its source vaccination's care
   record must be ACTIVE. Otherwise → `NOT_FOUND` (leak nothing). (A voided source has no path
   today; the check is for `VC-01-EDIT`.)
2. Already closed (`fulfilled_by_vaccination_id` not null) → `VALIDATION_FAILED` on
   `fulfillsDueItemId`: "This due date is already closed. Choose another one."
3. Its source was given after the new administration (`administered_on` later than the new
   `administeredOn`) → `VALIDATION_FAILED` on `fulfillsDueItemId`: "Choose a due date from a
   vaccine given on or before this one." Same date is allowed. The vaccine names don't have to
   match, and the due date may be in the future (an early booster).
4. Insert the new vaccination (and its own due item if `nextDueOn` is given), then
   `UPDATE vaccine_due_items SET fulfilled_by_vaccination_id = <new id>, version = version + 1,
   updated_at = <at>` on the item.
5. `change_log`: the new record's `vaccination.created` lists `fulfillsDueItemId` among its
   fields; plus `vaccination.due_fulfilled` on the **source** care record (entity version
   unchanged, as `prescription.zone_followed` does), fields `['nextDue']`.

Closing doesn't touch `schedule_version`: the reminder pass already skips fulfilled items
(`vaccineSource`), and `reconcile` cancels any pending occurrence its source no longer wants, so
the closed item's pending reminder is cancelled on the next pass and no new one is created. The reminder runner already
watches `vaccine_due_items` (`WATCHED_TABLES`), so the pass runs after the write.

### `vaccines.listOpenDueItems(petId)`

The picker's source: open items (`fulfilled_by_vaccination_id IS NULL`) of ACTIVE vaccinations of
that pet, archived pets included (same as `listForPet`), ordered by `due_on`, then `id`. Not
paged: one pet's open items are few. `overdue` uses the owner's today. Unknown or another owner's
pet → `NOT_FOUND`. It lists every open item; the "given on or before" rule is checked on save, as
the screen doesn't know the administration date until the owner enters it (the screen may filter
by it). `overdue` is simply `due_on` before the owner's today; items more than 30 days out are
listed too (the picker shows every open item, Care Due only the next 30 days).

### Vaccination reads

`nextDue.fulfilledByVaccinationId` is filled from the column; `nextDue.overdue` is `false` once
fulfilled. `fulfills` is read with a second LEFT JOIN (`vaccine_due_items f ON
f.fulfilled_by_vaccination_id = v.record_id`). Applies to `create`, `get` and `listForPet`.

### Docs and backlog

- `docs/decisions.md` (7 Dec 2026): overdue doses grouped per prescription; Stopped/Ended doses
  leave Care Due; doses shown for today only; Overdue from the instant (no grace); reopening on
  void deferred to `VC-01-EDIT`; how closing is validated.
- `docs/backlog.csv`: VC-04 → In Review at the end; add `VC-04-APP` (Care Due screen and the
  due-item picker, depends VC-04 LOCAL-01) and `VC-01-EDIT` (correct or void a vaccine, reopening
  a fulfilled due item; depends VC-01 VC-04).
- `apps/mobile/AGENTS.md`: a VC-04 bullet (contract, errors, tables to watch).

## Tests (written first)

Each Given/When/Then and edge case, against the in-memory database (`testing/test-data.ts`):

- Core: `vaccineDueGroup` boundaries (yesterday, today, today+30, today+31); `isDoseOverdue` at,
  before and after the instant.
- Order: overdue vaccines and overdue-dose rows first (oldest first, mixed), then due today, then
  the next 30 days; pet and source ids on each row.
- A vaccine due yesterday is Overdue; today is Due today; in 31 days is absent.
- A dose: before its time → `DOSE` today; one millisecond after → counted Overdue; logged Taken or
  Skipped → gone; invalidated (Stop) → gone.
- Grouping: three overdue doses of one prescription → one row, count 3, oldest instant; two
  prescriptions → two rows.
- Exclusions: archived pet; voided vaccination; fulfilled due item; Stopped prescription (doses
  before the stop gone too); Ended prescription; voided prescription; As needed prescription.
- Date boundary: owner zone for vaccines, prescription zone for doses (a dose just after local
  midnight with a far-off zone).
- Paging: 20 default, cursor continues, stale cursor → `VALIDATION_FAILED`; `petId` filter;
  another owner's pet → `NOT_FOUND`; an archived pet of this owner → empty page.
- Closing: closes the chosen item atomically (a failure after the insert leaves both unchanged);
  same name alone closes nothing; another pet's item → `NOT_FOUND`; already closed →
  `VALIDATION_FAILED`; source given later → `VALIDATION_FAILED`; same date allowed; future due
  date allowed; the closed item leaves Care Due and its reminder is cancelled by the pass; the new
  vaccination's own due item is created alongside; `change_log` entries and fields.
- `listOpenDueItems`: open only, order, `NOT_FOUND`.
- Vaccination reads: `fulfills` and `nextDue.fulfilledByVaccinationId`; a fulfilled past due date
  isn't Overdue.

## Left to the builder

- Query shapes and where the candidate reads live (one file `src/data/care-due/`).
- Whether `isDoseOverdue` and `vaccineDueGroup` sit in `vaccine-rules.ts`,
  `prescription-rules.ts` or a new `care-due-rules.ts`.
- Exact test file split.

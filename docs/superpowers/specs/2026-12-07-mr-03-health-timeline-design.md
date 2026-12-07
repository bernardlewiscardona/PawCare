# MR-03 — Browse the unified pet health timeline

Date: 7 Dec 2026 · Status: approved 7 Dec 2026 · Ticket: MR-03 · Branch: `MR-03-health-timeline`
· Spec: `docs/spec/epics/MR.md` (MR-03; MR-04 for voiding), `docs/design/erd-and-flows.md` ("Timeline
is a query/view, not a second history table"), `docs/decisions.md` (24 Nov 2026 dependency entry:
appointment entries are `MR-03-AP`)

## Intent

The owner wants one chronological view of a pet's recorded care, so they can see its health
history at a glance: what happened, when, and where to read more. The timeline holds nothing of
its own. It is a read over the records the owner already entered (medical events, vaccines given,
prescriptions), so editing or voiding a record changes its one entry and never adds a second.

## Goals

- A timeline read for the data layer (`timeline.list`) for one pet: medical events, administered
  vaccines and prescription starts, newest first, each once, with its type, date, title and the
  full canonical record it links to.
- Filters: one record type, and an inclusive date range (either end optional).
- Stable pages (default 20, max 100) that don't skip or repeat entries while records are added.
- Voided records hidden by default and shown, marked Voided, when asked (`includeVoided`).
- A prescription appears from its start date and keeps its one entry when it ends or is stopped;
  its lifecycle (Active, Ended, Stopped) shows on that entry.

## Non-goals

- **Appointments.** Completed visits join the timeline in `MR-03-AP`, after AP-05 (decision 24 Nov
  2026). That task widens `TimelineKind` and `TimelineEntry` with `APPOINTMENT` and adds a
  time-of-day sort step. The data layer and its screens ship in the same app bundle, so a wider
  union reaches no screen that doesn't know it; screens switch on `kind` exhaustively.
- **Voiding and correcting.** MR-04 (medical), `VC-01-EDIT` and `VC-02-EDIT` add them. The
  timeline already reads `status`, so their changes show without timeline work.
- **Attachment previews** ("deleted attachment previews" edge case): attachments arrive with MR-02.
- **Screens.** The timeline screen, its filter chips, "Show voided records" toggle and empty state
  are a new linked task `MR-03-APP`.

## Anti-goals

- **Nothing invented.** All three kinds are date-only, so an entry has a date and no time.
- **Nothing from the future.** A prescription with a start date after today (in the
  prescription's zone) is not history yet and stays off the timeline until that date (chosen by
  the user, 7 Dec 2026). It is still in the pet's prescription list. Medical events and vaccines
  can't be dated in the future, so the timeline only shows what has happened.
- **No clinical framing.** Entries are "Owner-entered" records as typed; nothing is summarised,
  inferred or verified.
- **No second copy.** No timeline table, no stored summary: an entry is its source record, read
  now.

## Approaches

1. **One query over `care_records` (chosen).** The shared parent already holds every record's
   kind, pet, date and status, with the index `(owner_id, pet_id, occurrence_date, id)`. One
   keyset query applies the type, date, voided and "started" filters and pages by date then ID,
   so pages stay full and stable; the page's records are then read in full through each kind's
   existing select and mapper. No migration.
2. **Merge the three per-kind `listForPet` lists in TypeScript.** Rejected: a page would need three
   cursors, every filter would be written three times, and hiding unstarted prescriptions after
   the fetch leaves pages short.
3. **A SQL view in a new migration.** Rejected: the same query as 1, plus a migration that every
   later change (appointments in `MR-03-AP`) has to rebuild.

The user handed the how to Claude ("go with your pick"); these are Claude's calls.

## Design

No migration and no `@pawcare/core` change: dates use `checkDate` and the lifecycle uses
`prescriptionLifecycle`, both already in core.

### Contract (`src/data/index.ts`, types)

```ts
type TimelineKind = 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION';

type TimelineEntry =
  | { kind: 'MEDICAL'; id: string; petId: string; date: string; title: string;
      record: MedicalEvent }
  | { kind: 'VACCINE'; id: string; petId: string; date: string; title: string;
      record: Vaccination }
  | { kind: 'PRESCRIPTION'; id: string; petId: string; date: string; title: string;
      record: Prescription };

interface TimelineQuery {
  petId: string;
  kind?: TimelineKind;       // omitted = every kind
  from?: string;             // YYYY-MM-DD, inclusive
  to?: string;               // YYYY-MM-DD, inclusive
  includeVoided?: boolean;   // default false
  limit?: number;            // 1–100, default 20
  cursor?: string;           // nextCursor of the previous page
}

interface TimelinePage { data: TimelineEntry[]; nextCursor: string | null }

interface TimelineRepository {
  list(query: TimelineQuery): Promise<TimelinePage>;
}
```

- `id` is the care record's ID; with `kind` it is the entry's stable identity and the link: the
  screen opens `medical.get`, `vaccines.get` or `prescriptions.get` with it.
- `date` is `care_records.occurrence_date`: the medical event's date, the administration date, or
  the prescription's start date. `title` is the event title, vaccine name or medication name.
- `record` is exactly what the kind's own `get` returns (same mapper), so the card can show the
  provider, next due date, lifecycle, stop time, status or void reason without a second read, and
  the entry can't drift from the detail screen. Status lives only on `record` (Claude's call: no
  copy on the entry that could disagree).
- `PawCareData.timeline` is wired in `open.ts` and `testing/test-data.ts` like the other
  repositories. `TimelineKind`, `TimelineEntry`, `TimelineQuery` and `TimelinePage` are exported
  from `index.ts`.

### What the timeline lists (`timeline.list`)

- **Pet:** `petId` is required. Errors come in this order: the query's own fields
  (`VALIDATION_FAILED`, every failure together), then the pet (`NOT_FOUND`), then the cursor, so a
  bad `petId` is `NOT_FOUND` before a cursor that names no record (amended 7 Dec 2026 to match the
  plan and the other repositories). The owner's pet, archived included (history stays readable, as in
  the per-kind lists). A malformed, unknown or another owner's `petId` is `NOT_FOUND`.
- **Kinds:** `MEDICAL`, `VACCINE` and `PRESCRIPTION` care records of that pet. `kind` narrows to
  one.
- **Voided:** only `ACTIVE` records unless `includeVoided: true`, which adds `VOIDED` ones in their
  place in the order (one entry each, `status: 'VOIDED'`).
- **Started prescriptions only:** a prescription is listed once its start date is on or before
  today in the prescription's own `time_zone`, worked out with core's `localDate(time_zone,
  deps.now())`, exactly as the prescription mapper does for its lifecycle, so an entry is never
  listed as `PLANNED`. This filter runs in the SQL query, so pages stay full. One `now` is
  captured per call; "today" is worked out once per distinct zone of the pet's prescriptions. A
  voided prescription that hasn't started stays hidden with `includeVoided` too (Claude's call:
  it is not history either way).
- **Date range:** `from` and `to` compare against `occurrence_date`, both inclusive. A prescription
  is placed by its start date only: one that started before `from` and is still running is not
  in a range that starts later.
- **Order:** `occurrence_date` descending, then `id` descending. IDs are UUIDv7, so records on the
  same day show newest-entered first. The spec's "timestamp when available" step has nothing to
  sort for these date-only kinds; `MR-03-AP` adds it between date and ID for appointments.
- **Paging:** keyset on `(occurrence_date, id)`. `nextCursor` is the last entry's ID; the next call
  looks up that record's date (same owner and pet, any of the three kinds, any status) and
  continues strictly after it. A record added above the cursor doesn't shift later pages; one
  added below appears in its place. A cursor that no longer names such a record is
  `VALIDATION_FAILED` on `cursor` (`badCursor()`): re-read from the first page. The cursor is a
  position, not bound to the filters (Claude's call, matching the per-kind lists): reused with
  other filters it still continues after that record's place. The screen keeps the same filters
  across pages; changing a filter starts again from the first page.
- **Empty:** no matching entry → `{ data: [], nextCursor: null }`. The screen's empty state tells
  "no history yet" from "nothing matches" by whether filters are set.

### Validation (`timeline-input.ts`)

One `VALIDATION_FAILED` listing every failure, as in the other repositories:

- unknown keys; `petId`, `cursor` not strings; `limit` not a number (shape, `src/data/shape.ts`);
- `kind` not one of the three → "Choose Medical, Vaccine or Prescription.";
- `from` / `to` not a real `YYYY-MM-DD` date → core's `checkDate` message;
- `to` before `from` → on `to`: "The end date can't be before the start date.";
- `includeVoided` not a boolean;
- `limit` and `cursor` form through `parsePageQuery`.

### Neighbours

- `medical.listForPet`'s doc comment ("MR-03 may replace this with the timeline") becomes a plain
  description; the per-kind lists stay for their own screens.
- Anything that changes a record's date later (MR-04, `VC-01-EDIT`, `VC-02-EDIT` changing
  `startsOn`) must update `care_records.occurrence_date` in the same write: the timeline orders
  and filters by it alone. Recorded in `apps/mobile/AGENTS.md`.

### Docs and backlog

- `docs/decisions.md` (7 Dec 2026): unstarted prescriptions stay off the timeline; one type filter;
  a prescription is placed by its start date only; entries carry the full record; appointments
  stay in `MR-03-AP`.
- `docs/backlog.csv`: MR-03 → In Review at the end; add `MR-03-APP` (timeline screen on the phone
  data layer, depends MR-03 LOCAL-01).
- `apps/mobile/AGENTS.md`: an MR-03 bullet (contract, errors, order, tables to watch:
  `['care_records', 'medical_events', 'vaccinations', 'vaccine_due_items', 'prescriptions',
  'prescription_times', 'pets', 'owners']`; re-read on focus, since a prescription appears when
  its start date arrives).

## Tests (written first)

Against the in-memory database (`testing/test-data.ts`), with its injected clock (`deps.now`)
for the start-date and zone boundaries:

- **AC1:** a medical event, a vaccine and a started prescription each appear once, with kind, date,
  title, `id` and a `record` equal to the kind's `get`.
- **AC2:** `kind` filter for each kind; `from` only, `to` only, both, boundaries inclusive; only
  the selected pet's records (a second pet's are absent); newest first; empty result.
- **AC3:** a record voided (set directly in the test database, since no void call exists yet) is
  absent by default and present once with `record.status: 'VOIDED'` and its reason with
  `includeVoided`; a voided prescription starting tomorrow stays absent with `includeVoided`;
  a stopped prescription keeps one entry at its start date with `lifecycle: 'STOPPED'`; an ended
  one shows `ENDED`.
- **Order:** same-day records of different kinds order by ID descending; ties across kinds.
- **Paging:** default 20; `limit` 1 and 100; walking every page returns each entry exactly once; a
  record inserted after page 1 above the cursor doesn't appear in page 2 and nothing repeats; a
  cursor of another pet's record or an unknown ID → `VALIDATION_FAILED` on `cursor`; a bad
  `petId` with a bad cursor → `NOT_FOUND`.
- **Started prescriptions:** starting tomorrow → absent; starting today → present; the boundary
  follows the prescription's zone, not the owner's (a zone already past midnight vs. one not yet).
- **Pets:** archived pet → its history; another owner's pet, unknown or malformed `petId` →
  `NOT_FOUND`.
- **Validation:** each rule above, and several failures reported together.
- **Edge cases:** empty history; same-day events.

## Left to the builder

- The SQL shape for the per-zone "today" (for example a JSON map passed to `json_each`, or one
  `OR` term per zone).
- How the page's records are read in full: reuse or export each kind's select and mapper with an
  `id IN (…)` read, keeping the page order.
- File layout under `src/data/timeline/` and the test file split.

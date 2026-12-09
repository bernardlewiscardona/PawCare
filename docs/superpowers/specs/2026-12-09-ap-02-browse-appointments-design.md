# AP-02 — Browse my appointment diary

Date: 9 Dec 2026 · Status: approved 9 Dec 2026 · Ticket: AP-02 · Branch: `AP-02-browse-appointments` ·
Spec: `docs/spec/epics/AP.md` (AP-02), `docs/design/erd-and-flows.md` (§2 rules: "Needs Update is a
view condition: status=PLANNED and start <= server now"; §8 appointment diary lifecycle)

## Intent

An owner sees the visits they recorded (AP-01) in one place, across all pets or for one pet:
what is coming up, what has happened and still needs an outcome, and what is finished. It is the
read side of the diary; nothing here changes a visit, and time passing never completes one.

## Goals

- `appointments.list(query)` in the `src/data` contract, with three views: Upcoming, Needs Update
  and History.
- `Appointment` (returned by `get`, `create` and `list`) gains `cancelReason` and
  `outcomeRecordedAt`, so a History detail can show them.
- Contract notes in `apps/mobile/AGENTS.md`; the linked task `AP-02-APP` in `docs/backlog.csv`.

## Non-goals

- Cancel (AP-04) and outcomes (AP-05): until they exist, nothing reaches History in the app.
  Tests put Completed, Canceled and Missed rows in directly.
- Screens, empty states, Retry and the Owner-entered label: `AP-02-APP`.
- Counts or badges for the views (not in the spec).
- A migration: AP-01's indexes (`appointments_owner_start`, `appointments_owner_pet_status_start`)
  serve these reads.

## Anti-goals

- A Planned visit whose start has passed never shows as Completed, and never leaves Needs Update
  on its own.
- No fabricated data: a view with no visits is an empty page, never a placeholder.
- Nothing about another owner leaks: an unknown or other owner's pet or cursor gives the same
  answer as a malformed one.

## Approaches

1. **One `list` with a `view` field (chosen).** One entry point, one paging scheme, one input
   parser; the History-only filters are refused in the other views. Matches `timeline.list`.
2. Three methods (`upcoming`, `needsUpdate`, `history`). Tighter types per view, but three parsers
   and three sets of tests for the same query with a different `WHERE` and order.
3. One unsorted read and filtering in the app. Breaks the spec's stable pagination and pushes the
   Needs Update rule into the screens.

## Design

### Query

```ts
type AppointmentView = 'UPCOMING' | 'NEEDS_UPDATE' | 'HISTORY';

interface AppointmentListQuery {
  view: AppointmentView;
  petId?: string;                                   // omitted = All Pets
  status?: 'COMPLETED' | 'CANCELED' | 'MISSED';     // HISTORY only
  from?: string;                                    // YYYY-MM-DD, HISTORY only, inclusive
  to?: string;                                      // YYYY-MM-DD, HISTORY only, inclusive
  limit?: number;                                   // 1–100, default 20
  cursor?: string;                                  // nextCursor from the previous page
}
```

Validation (`parseAppointmentListQuery`), all failures in one `VALIDATION_FAILED`:

- Unknown keys: `NOT_ALLOWED`. `view` missing: `REQUIRED`; another value: "Choose Upcoming, Needs
  Update or History."
- `status`, `from`, `to` outside HISTORY: `NOT_ALLOWED`. A bad `status`: "Choose Completed,
  Canceled or Missed."
- `from` / `to` not real dates: the `checkDate` message; `to` before `from`: the timeline's
  "The end date can't be before the start date."
- `petId` not a string: `INVALID`. A string of the wrong form is answered `NOT_FOUND` by the
  repository, like the timeline.
- `limit` and `cursor`: `parsePageQuery` (same messages as every other list).

### Views

One clock reading (`deps.now()`) per call, compared with `starts_at_utc` as text (safe because of
the ISO format CHECKs).

| View | Rows | Order |
| --- | --- | --- |
| UPCOMING | `status = 'PLANNED' AND starts_at_utc > now` | `starts_at_utc ASC, id ASC` |
| NEEDS_UPDATE | `status = 'PLANNED' AND starts_at_utc <= now` | `starts_at_utc DESC, id DESC` |
| HISTORY | `status IN ('COMPLETED','CANCELED','MISSED')`, then `status`, `from`, `to` | `starts_at_utc DESC, id DESC` |

- A visit that has started but not ended is in Needs Update (the ERD's `start <= now`).
- Needs Update is newest first (my call): the visit just come back from is the one most likely
  to be updated, and a visit keeps its place in the order when it moves to History.
- `from` / `to` compare the visit's local start date in its own zone, the date the owner sees
  (`care_records.occurrence_date`, written by AP-01).
- All Pets includes every pet's visits; archived pets are not filtered out anywhere, and the
  `petId` filter accepts an archived pet. A malformed, unknown or other owner's `petId` is
  `NOT_FOUND`.

### Paging

Keyset on `(starts_at_utc, id)` in the view's direction; the page reads `limit + 1` rows and
`nextCursor` is the last ID shown, or `null`. A cursor must name an appointment of this owner
(and of `petId` when given); otherwise `VALIDATION_FAILED` on `cursor` with the shared message.
The cursor is positional, so a visit that changed view between two pages (time passed, or it was
canceled) still marks a valid place.

### Result

```ts
interface AppointmentListItem extends Appointment { petName: string }
interface AppointmentPage { data: AppointmentListItem[]; nextCursor: string | null }
```

`Appointment` gains `cancelReason: string | null` and `outcomeRecordedAt: string | null`. All
reads happen in one `db.read`, so each page is consistent.

### Live updates

A visit moves from Upcoming to Needs Update because time passes, not because data changed, so
`useLiveQuery` won't re-run for it. The app reloads the view when the screen regains focus;
`AGENTS.md` says so.

## Tests

- Each view: membership, order, ties broken by ID, All Pets and one pet, `petName` on each item.
- The start-time boundary: a visit starting exactly now is Needs Update; one a millisecond later
  is Upcoming. An in-progress visit is Needs Update. A past Planned visit is never in History.
- History: newest first; `status` filter; inclusive `from` / `to` on the local date (a visit whose
  UTC date differs from its local date is filtered by the local one).
- Paging: default 20, a full walk with `limit` 2 returns every row once, `nextCursor` null at the
  end; a cursor of another owner, another pet or a non-appointment record is refused.
- Validation: every rule above, several at once in one error.
- Owner safety: another owner's visits never appear; another owner's or an unknown pet is
  `NOT_FOUND`; same provider name in different cities and same-name pets come back as separate
  items with their own `petId`.
- Archived pet: its visits appear in History through the pet filter and in All Pets.
- `get` returns `cancelReason` and `outcomeRecordedAt`; a stale or another owner's ID is
  `NOT_FOUND`.

## Left to the builder

- Whether the list query joins `care_records` for the date filter or reads the date another way,
  as long as it is the stored local start date.
- Helper names and file split inside `src/data/appointments`.

# MR-03-AP — Appointment entries in the health timeline

Date: 10 Dec 2026 · Status: approved 10 Dec 2026 · Ticket: MR-03-AP · Branch: `MR-03-AP-timeline-appointments`
· Spec: `docs/spec/epics/MR.md` (MR-03), `docs/spec/epics/AP.md` (AP-05 AC3),
`docs/design/erd-and-flows.md` ("Timeline is a query/view, not a second history table"), MR-03
design (`2026-12-07-mr-03-health-timeline-design.md`), `docs/decisions.md` (24 Nov 2026 dependency
entry; 10 Dec 2026 AP-05 entry)

## Intent

MR-03 shipped the health timeline for medical events, vaccines and prescriptions and left visits to
this task, after AP-05 let the owner mark a visit Completed. The owner should see each visit they
marked Completed once in the pet's health history, in its place by date and time, linking to the
visit. Planned visits are still upcoming or need an update; Missed and Canceled visits are diary
history only (AP-05 AC3), so none of them are health history.

## Goals

- `timeline.list` lists the pet's `COMPLETED` visits as `APPOINTMENT` entries, each once, with
  the visit as its `record`.
- The spec's sort: local date descending, then the start time when the entry has one, then ID.
- `kind: 'APPOINTMENT'` filters to visits; the date range applies to the visit's local start date.

## Non-goals

- **A visit's linked medical events on its entry** (no `linkedMedicalEventIds`): chosen by the
  user. Linked events are their own `MEDICAL` entries, marked by `record.appointmentId`, which is
  how the spec's "not mistaken for duplicated appointments" is met. A screen that needs the list
  asks for it later.
- **A separate time field on the entry:** chosen by the user. `record.localStartTime` and
  `record.timeZone` already carry it; date-only entries still get no invented time.
- **Screens:** the "Visits" chip and the visit card are `MR-03-APP`.

## Anti-goals

- No Planned, Missed or Canceled visit on the timeline, ever, `includeVoided` included.
- Completing a visit creates no clinical finding; the entry is the owner-entered visit as typed.
- No stored copy: the entry is the visit, read now.

## Approaches

1. **Widen the one `care_records` query (chosen).** Add `APPOINTMENT` records whose visit is
   `COMPLETED`, left-join `appointments` for the start, and add the start as the middle sort and
   cursor key. Pages stay full and stable, filters stay written once.
2. **Merge a second, appointment-only list in TypeScript.** Rejected for the reason MR-03 rejected
   it: two cursors, filters written twice, short pages.
3. **A SQL view.** Rejected as in MR-03: the same query plus a migration later changes must
   rebuild.

There is one sensible way: the MR-03 design already reserved the kind and the sort step for this
task.

## Design

No migration, no `@pawcare/core` change.

### Contract

- `TimelineKind` adds `'APPOINTMENT'`.
- `TimelineEntry` adds
  `{ kind: 'APPOINTMENT'; id; petId; date; title; record: Appointment }`: `date` is the visit's
  local start date in its own zone (`care_records.occurrence_date`, which AP-03 keeps in step on
  reschedule), `title` is the visit title, `record` is exactly what `appointments.get` returns.
- The `TimelineEntry` doc comment adds `appointments.get` to the links.

### What `timeline.list` lists

- **Which visits:** the pet's `APPOINTMENT` care records whose `appointments.status` is
  `COMPLETED`. Visits are never voided, so `includeVoided` changes nothing for them. An archived
  pet's Completed visits show, like the rest of its history.
- **Order (user's choice, option A):** `occurrence_date` DESC, then the start instant DESC with
  date-only entries after every timed entry of that date, then `id` DESC. So on one date the
  visits come first, latest start first, then the date-only entries newest-entered first (the
  notes from a visit sit just below it). The start compared is `starts_at_utc`: visits sharing a
  local date in different zones order by when they really happened.
- **Sort key (Claude's call):** `COALESCE(a.starts_at_utc, '')`. The empty string sorts below
  every ISO instant, so date-only entries come last within their date in DESC order, and the
  keyset comparison `(occurrence_date, start, id) < (?, ?, ?)` stays exact with no NULLs.
- **Cursor:** the lookup reads the cursor record's date and sort key and accepts any of the four
  kinds, any status (unchanged rule: a position, not bound to the filters). Another pet's or an
  unknown ID is still `VALIDATION_FAILED` on `cursor`.
- **Full records:** a batch read `readAppointments(c, ownerId, ids)` in
  `appointment-repository.ts`, using the existing select and `toAppointment`, beside the other
  kinds' batch reads, in the same read transaction.

### Validation

`kind` accepts `APPOINTMENT`. `KIND_MESSAGE` becomes "Choose Medical, Vaccine, Prescription or
Visit." ("Visit" matches the app's own wording; Claude's call).

### Docs and backlog

- `apps/mobile/AGENTS.md`: the MR-03 bullet gains visits, the order rule and `appointments` in the
  tables the timeline screen watches.
- `docs/decisions.md` (10 Dec 2026): Completed visits on the timeline; same-date order (option A);
  no linked-event IDs or time field on the entry.
- MR-03 design: no edit (it already names this task). `docs/backlog.csv`: MR-03-AP → In Review at
  the end. `MR-03-APP` stays the screen task.

## Tests (written first)

In-memory database with the injected clock, in a new `timeline/timeline-appointment.test.ts`:

- A Completed visit appears once: kind, date (local start date), title, `id`, and `record` equal to
  `appointments.get`.
- Planned (before and after its start), Missed and Canceled visits are absent, also with
  `includeVoided`.
- A linked medical event is its own `MEDICAL` entry with `record.appointmentId`; the visit is still
  listed once; voiding the event hides only the event.
- `kind: 'APPOINTMENT'` lists only visits; every other kind excludes them.
- `from`/`to` use the visit's local date: a late-evening Los Angeles visit (next day in UTC) is in
  a range ending on its local date and not in one starting the next day.
- Another pet's visit is absent; an archived pet's Completed visit is present.
- Order: two visits on one date, later start first; two visits in different zones on one local
  date by their real instant; a timed visit before date-only entries of its date; dates still
  descending across days.
- Paging: `limit: 1` across a day with two visits and two date-only entries returns each entry
  exactly once in order; a visit's ID works as a cursor; another pet's visit as cursor is
  `VALIDATION_FAILED` on `cursor`.
- Validation: `kind: 'APPOINTMENT'` accepted; an unknown kind gives the new message.
- The read writes nothing (no `change_log` row).

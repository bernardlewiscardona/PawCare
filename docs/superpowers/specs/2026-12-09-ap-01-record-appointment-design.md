# AP-01 — Record an upcoming pet appointment

Date: 9 Dec 2026 · Status: approved 9 Dec 2026 · Ticket: AP-01 · Branch: `AP-01-record-appointment` ·
Spec: `docs/spec/epics/AP.md` (AP-01), `docs/design/erd-and-flows.md` (APPOINTMENTS, §8 appointment
diary lifecycle), `docs/decisions.md` (appointment scope and changes, both confirmed)

## Intent

An owner records a vet visit they arranged outside PawCare, so it sits in their diary with its
details. PawCare is a diary, not a booking system: saving never reserves, confirms or contacts
anything. Reminders for the visit come next, in the linked task `RM-02-AP`.

## Goals

- Migration `0012-appointments`: an `appointments` table that mirrors the PostgreSQL baseline
  column for column, with the SQLite conversions in CLAUDE.md, so it uploads later as a copy.
- `appointments.create(input)` and `appointments.get(id)` in the `src/data` contract.
- Shared rules in `@pawcare/core`: field limits, the start time (future, clock changes), the
  duration, the overlap test, and the exact confirmation copy.

## Non-goals

- Reminders for appointments (`RM-02-AP`), and appointment actions in the inbox (`RM-04-AP`).
- The diary list and its Upcoming / Needs Update / History views (AP-02).
- Edit, reschedule (AP-03), cancel (AP-04), outcomes (AP-05), timeline entries (`MR-03-AP`).
- Screens: the form, the overlap prompt and the saved message are the linked task `AP-01-APP`
  (to add to `docs/backlog.csv`).

## Anti-goals

- Anything that reads as a booking: no confirmation number, reservation reference, availability or
  "confirmed" status in the returned data or the copy.
- Health text in `change_log`: field names only.
- A slot constraint that refuses overlaps. Overlaps are legitimate and only warn.

## Approaches

1. **Data layer for AP-01 alone, reminders in `RM-02-AP` (chosen).** Matches the backlog split and
   the CLAUDE.md rule that a missing integration adapter becomes a linked subtask, so AP-01 can be
   Done on its own.
2. **AP-01 plus `RM-02-AP` together.** Delivers the "receive reminders" part of the user story in
   one go, but makes a larger change and breaks the house rule of splitting adapters out.
3. **AP-01 plus a basic list.** Would take over AP-02's sorting, paging and view rules before they
   are designed.

## Design

### Table (migration 0012)

`appointments`, keyed by `record_id`, with a same-owner, same-pet composite FK to
`care_records (owner_id, pet_id, id, kind)` and `kind = 'APPOINTMENT'`. Columns and CHECKs copy the
PostgreSQL baseline (`20261123132746_erd_schema`):

| Column | Rule |
| --- | --- |
| `title` | 1–150 characters after trimming |
| `provider_name` | 1–150 after trimming |
| `provider_contact` | NULL or 1–200 (plain text, not a provider account) |
| `location` | NULL or 1–500 |
| `notes` | NULL or ≤ 2,000 |
| `starts_at_utc`, `ends_at_utc` | ISO-8601 UTC with milliseconds; end is 1–480 minutes after start |
| `time_zone` | the entered IANA zone, 1–64 characters |
| `status` | `PLANNED` `COMPLETED` `CANCELED` `MISSED`; AP-01 writes only `PLANNED` |
| `cancel_reason`, `outcome_recorded_at`, `outcome_actor_id` | NULL here; the baseline's outcome and cancel-reason CHECKs are copied |
| `schedule_version` | `INTEGER ≥ 1`, default 1 (ready for `RM-02-AP`) |

Indexes mirror the baseline: `(owner_id, starts_at_utc, record_id)` and
`(owner_id, pet_id, status, starts_at_utc)`. The parent `care_records` row has `kind =
'APPOINTMENT'`, `occurrence_date` = the start's local date in the entered zone, `version = 1` and
`provenance = 'OWNER_ENTERED'`; `care_records` already refuses to void appointments.

### Input and validation

```ts
interface CreateAppointmentInput {
  petId: string;
  title: string;
  providerName: string;
  providerContact?: string | null;
  location?: string | null;
  notes?: string | null;
  startDate: string;              // YYYY-MM-DD, local to timeZone
  startTime: string;              // HH:MM, local to timeZone
  timeZone: string;               // IANA, entered explicitly; the screen may prefill the owner zone
  durationMinutes: number;        // whole number, 1–480
  repeated?: 'EARLIER' | 'LATER'; // only when the time happens twice
  confirmOverlap?: boolean;       // resend after the overlap warning
}
```

Errors, in this order:

1. Shape (types, allowed keys) → `VALIDATION_FAILED`.
2. Unknown, malformed, archived or another owner's pet → `NOT_FOUND` (leaks nothing). This runs
   before the field rules, as in every other repository.
3. Field rules, all listed together → `VALIDATION_FAILED`. Blank optional text becomes NULL. The
   zone uses `checkTimeZone` from `@pawcare/core`. Start time, reusing the rule behind
   `checkReminderStart`: a time skipped by a clock change is refused; a time that happens twice
   needs `repeated` (earlier or later instant); the resolved instant must be after now. Errors are
   on `startTime`, or on `startDate` for a date before today in the entered zone.
4. Overlap, once everything else is valid: another `PLANNED` appointment for the same pet whose
   interval meets `start < other.end AND other.start < end`. Visits that only touch (one ends as
   the other starts) don't overlap; other pets and non-Planned visits are ignored. Without
   `confirmOverlap: true` → `CONFIRMATION_REQUIRED` with `warnings.startTime`, and the details
   identify each overlapping visit (ID, title, local start and end, zone) so the screen can name
   it. The warning implies nothing about clinic availability.

The pet check and the overlap check run inside the write transaction, so a later archive (PF-04)
or a concurrent save can't slip between check and insert.

### Write

One transaction: the `care_records` row, the `appointments` row, and one `change_log` row
(`entity_type = 'care_record'`, `action = 'create'`, field names only). The end is start plus the
duration in absolute minutes.

### Read

`create` returns the saved `Appointment`; `get(id)` returns one by ID, any status, archived pets
included (like `medical.get`); unknown or another owner's → `NOT_FOUND`.

```ts
interface Appointment {
  id: string;
  petId: string;
  title: string;
  providerName: string;
  providerContact: string | null;
  location: string | null;
  notes: string | null;
  startsAt: string;     // UTC
  endsAt: string;       // UTC
  timeZone: string;
  localStartDate: string;
  localStartTime: string;
  durationMinutes: number;
  status: 'PLANNED' | 'COMPLETED' | 'CANCELED' | 'MISSED';
  provenance: 'OWNER_ENTERED';
  version: number;
  createdAt: string;
  updatedAt: string;
}
```

### Copy

`@pawcare/core` exports the saved message verbatim: "Saved to your diary. Arrange or confirm this
visit directly with your clinic". The screen shows it after `create` resolves.

### Retry and double submit

A save on the phone either commits or throws, so there is no request ID (CLAUDE.md, release 1).
A failed save leaves no rows. A repeated identical save overlaps the first and stops at the
overlap warning, so a double tap can't create a duplicate without an explicit Continue.

## Tests

- Each Given/When/Then: valid save (parent, subtype and change log rows in one transaction, UTC
  instants, entered zone, local occurrence date, version 1, Owner-entered); the copy constant and
  no booking-like fields; overlap warning, then `confirmOverlap` saves; identical resend warns;
  injected failure leaves no rows.
- Field limits at each boundary (0/1/150/151, 200/201, 500/501, 2,000/2,001, duration 0/1/480/481
  and non-integers), past start, invalid zone.
- Edge cases: archived, unknown and another owner's pet → `NOT_FOUND`; spring-forward gap refused;
  fall-back time without a choice refused, and `EARLIER`/`LATER` give the two instants; a visit in
  another zone than the owner's (travelling) keeps its own zone; legitimate overlap with Continue;
  touching intervals, another pet's visit and non-Planned visits don't warn.
- Shared: `get` for another owner's appointment → `NOT_FOUND`; schema tests show the CHECKs and
  the composite FK reject bad rows written directly (`schema-0012.test.ts`).
- Core rules have Vitest specs next to the code.

## Left to the builder

File layout under `src/data/appointments` and `packages/core` (follow `custom-reminders`), the
exact error messages, and adding `AP-01-APP` to `docs/backlog.csv`.

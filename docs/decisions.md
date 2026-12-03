# Product decisions & release gates

From spec v1.1. A ticket is not **Ready** while a decision affecting it is open.

| Decision | Status | Proposed default | Affected tickets |
| --- | --- | --- | --- |
| Appointment scope | ✅ Confirmed | Owner-maintained visit diary; arrangements happen outside PawCare | AP-01–AP-05 |
| Appointment changes | ✅ Confirmed | Owners edit/cancel any time; no provider cutoff | AP-03, AP-04 |
| Inventory ownership | ⏳ Open | Owner household; items linkable to several pets | IN-01–IN-04 |
| Shared caregivers | ✅ Confirmed 2026-11-23 | Excluded from the first release (owner-only) | PF-01–PF-04; all permissions |
| Reminder defaults | ✅ Confirmed 2026-12-03 | 24h before appointments; 7 days before vaccines; date-only reminders at 09:00 owner time; medication times entered by owner | VC-04, RM-01–RM-04 |
| Permanent deletion | 🚫 Release gate | In-app reauthentication; product/legal to approve retention exceptions and a measurable completion target | FN-02 |
| Supported iOS/Android versions | 🚫 Release gate | Agree at refinement | All (QA) |
| Technology stack | ✅ Confirmed | Expo + React Native + TS, NestJS, PostgreSQL + Prisma, pnpm workspaces | SETUP-01 → everything |
| Repository provider | ✅ Confirmed | GitHub (Actions, branch protection, secret scanning) | SETUP-01 |
| PR approvers / merge rights | ⏳ Open | — | SETUP-01 |
| Pet weight range by species | ✅ Confirmed 2026-11-23 | One range for every species: >0 to 1,000 kg, 1 g steps (no per-species limits) | PF-02 |
| Pet weight display unit | ✅ Confirmed 2026-11-23 | kg or lb for body weight only, saved as an owner preference; always stored in kg | PF-01, PF-02 |
| Pet photo in PF-02 | ✅ Confirmed 2026-11-23 | Deferred until MR-02 file storage and scanning exist; pets save without a photo | PF-02, MR-02 |
| Pets need a finished owner profile | ✅ Confirmed 2026-11-23 | `POST /v1/pets` returns 409 `PROFILE_SETUP_REQUIRED` until PF-01 setup is done, so pet dates use the owner's real time zone (fixes `erd-review.md` item 9 for pets) | PF-02, PF-02-APP |
| Species list | ✅ Confirmed 2026-11-23 | Dog, Cat, Bird, Rabbit, Other (Other requires a description) | PF-02 |
| D-ERD-1 Prescription zone vs owner zone change | ✅ Confirmed 2026-11-23 | Prescriptions follow the owner zone by default (`prescriptions.follows_owner_zone`, default true); `time_zone` holds the effective zone | RM-01, VC-02, VC-03 |
| D-ERD-2 Archive with past Planned (Needs Update) visits | ⏳ Open | Block archive on *any* Planned visit, not only upcoming | PF-04, AP-05 |
| D-ERD-3 Vaccine fulfillment cardinality | ✅ Confirmed 2026-11-23 | One administration fulfills at most one due item; unique FK | VC-04 |
| D-ERD-4 Public ID format | ✅ Confirmed 2026-11-23 | UUIDv7 for every ID, generated in the database (no sequential IDs) | FN-01, all |
| Sign-in timing | ✅ Confirmed 2026-11-23 | Postponed. Development-only `X-Dev-Owner` header (`AUTH_MODE=dev`, refused in production) until AUTH-01 adds Google sign-in | FN-01, AUTH-01, all |
| Release 1 is local-first | ✅ Confirmed 2026-11-24 | Data lives in an encrypted SQLite database on the phone; the NestJS API is parked, not deleted. Shared rules live in `packages/core`. Android is checked now, iOS later as `LOCAL-01-IOS`; Expo Go is allowed in development only (unencrypted, with a visible banner) | LOCAL-01, all |
| Notifications in release 1 | ✅ Confirmed 2026-12-03 | Scheduled on the phone (`expo-notifications`); "push on" means "alert me on this phone". No device tokens or push provider until AUTH-01 | RM-01–RM-04, IN-04 |

See `docs/design/erd-review.md` for the full ERD review.

## Decision log

Record resolved decisions here (date, decision, who approved, affected tickets).

- 2026-11-04 — Scope confirmed by product owner: pet owners only; appointment records always labeled Owner-entered.
- 2026-11-19 — Stack confirmed by the user: Expo + React Native + TypeScript, NestJS, PostgreSQL + Prisma, pnpm workspaces. Repository provider: GitHub.
- 2026-11-19 — SETUP-01 tooling: the API uses Vitest and oxlint instead of the Jest/ESLint proposed in the ticket. NestJS 12 is ESM-only and generates projects with Vitest and oxlint; Jest needs extra ESM workarounds. The mobile app keeps ESLint (`expo lint`). Revisit if the team prefers Jest.
- 2026-11-23 — ERD decisions approved by the user while implementing the database schema (branch `SETUP-01_Migrations`): D-ERD-1 prescription zone follows the owner zone by default (`follows_owner_zone`); D-ERD-3 one administration fulfills at most one due item; D-ERD-4 UUIDv7 IDs everywhere. The schema also applies the `erd-review.md` fixes for items 5, 6, 7, 10, 12, 14 and 15. D-ERD-2 (archive with Needs Update visits) is application logic and stays open.
- 2026-11-23 — Sign-in postponed by the user; Google sign-in (OAuth) planned as AUTH-01. Until then the API identifies the owner from a development-only `X-Dev-Owner` header (`AUTH_MODE=dev`). The app still saves to the API; it is not an offline app (superseded 24 Nov 2026). FN-01's expired-session criterion moves to AUTH-01.
- 2026-11-23 — PF-02 refinement, approved by the user: one weight range for every species (>0–1,000 kg); kg/lb display unit for body weight only, as an owner preference (the "never convert units" guardrail covers doses and clinical units, not body weight display); pet photos deferred until MR-02; species list confirmed; shared caregivers excluded from release 1.
- 2026-11-23 — PF-02 spec review, fixes approved by the user: an owner must finish profile setup before adding a pet (409 `PROFILE_SETUP_REQUIRED`; the app sends them to setup), so "today" is never the placeholder UTC date. Kilograms take at most 3 decimals and the range is checked before rounding; the weight error names the limit in the unit the owner typed. Birth and measurement dates before 1900 are rejected.
- 2026-11-24 — Release 1 becomes local-first, for privacy and cost: health data stays in an encrypted SQLite database on the owner's phone and no server is needed to ship. The API is parked and its rules move to `packages/core` so both sides share one copy. Android is verified now; iOS follows as `LOCAL-01-IOS`. Expo Go is a development-only exception (database not encrypted, shown with a banner).
- 2026-11-24 — Dependency loop broken, approved by the user. The spec makes VC-01 depend on MR-03 (`epics/VC.md`) and MR-03 depend on VC-01, VC-02 and AP-05 (`epics/MR.md`), so neither could become Ready. Following the delivery order in `00-overview.md` (MR-03's medical, vaccine and prescription support ships in phase 1; the appointment adapter comes later), VC-01 now depends on PF-02 only, MR-03 on MR-01, VC-01 and VC-02, and the appointment entries move to the linked subtask MR-03-AP (depends on MR-03 and AP-05). This entry supersedes those two dependency notes; the epic files keep the spec v1.1 wording.
- 2026-11-24 — Date CHECK rule changed, approved by the user during VC-01. SQLite date-only columns use `CHECK (date(x) IS x)`, not `= x`: `date()` returns NULL for values such as `2026-13-01` or `2026-1-1`, and a `CHECK` that evaluates to NULL passes. Migration 0004 uses the new form. The older columns `pets.birth_date`, `pets.weight_measured_on` (0001) and `care_records.occurrence_date` (0003) still use `=`; the repositories validate every date first, and a table-rebuild migration to tighten them is tracked as LOCAL-03.
- 2026-12-03 — RM-01 refinement, approved by the user. Reminder defaults confirmed as the spec proposes (24 hours before visits, 7 days before vaccines, 09:00 owner time for date-only reminders). Release 1 schedules notifications on the phone with `expo-notifications`: no device-token table, push provider or server, so the spec's expired-token and multiple-device cases wait for AUTH-01; in-app reminders always work. RM-01 also ships a notification-permission module (`src/lib/notifications.ts`) so its first criterion is tested.
- 2026-12-03 — Travel ("zone changes during travel", RM-01), chosen by the user: notice and ask. When the phone's time zone runs on a different clock from the owner's, the app offers the time-zone change preview; nothing moves until the owner confirms, and "keep my zone" is remembered for that zone until the phone is back on the owner's clock. Regenerating occurrences after a zone change waits for RM-02 and VC-02 (`RM-01-REGEN`). Android's exact-alarm permission belongs to RM-02.
- 2026-12-04 — RM-02 refinement, approved by the user. Late vaccine reminders: when the planned trigger (lead days before the due date, at the delivery time) has already passed and the vaccine is not yet overdue, the reminder fires at the next delivery time, or at `now` when that would pass the due date; an overdue vaccine gets no new reminder for a past trigger.
- 2026-12-04 — Delivery and outage on the phone (RM-02). With no provider and no retries, a trigger the OS already showed is in the inbox on time. One that passed without a notification goes to the inbox only (no late alert), is labelled delayed when it reaches the inbox more than 15 minutes after its trigger, and is suppressed (kept, never shown) when more than 24 hours late and the phone never handed it to the OS.
- 2026-12-04 — One `reminders.reconcile()` replaces per-source writes (RM-02): each source adapter says which occurrences should exist, and reconcile creates, moves or cancels them. An occurrence already delivered is never re-created; a timing change moves the whole schedule to one new `schedule_version`.
- 2026-12-04 — Restore keeps reminders off (PF-04). Schedules suppressed by archive (or disabled) get no new occurrences when the pet or source is eligible again; they stay off until the owner explicitly recreates them, which needs a new `schedule_version`.
- 2026-12-04 — Android's exact-alarm permission moves from RM-02 to `RM-02-RX` (prescription dose reminders), amending the 3 Dec entry: a 09:00 vaccine alert a few minutes late is harmless days before a due date; set dose times are where it matters. `RM-01-REGEN`'s vaccine part is delivered by RM-02; its dose part waits for `RM-02-RX`.

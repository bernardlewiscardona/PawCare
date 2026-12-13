# IN-04 — Low-stock and expiry alerts

Date: 14 Dec 2026 · Status: approved · Ticket: IN-04 · Branch: `IN-04-stock-alerts` ·
Spec: `docs/spec/epics/IN.md` (IN-04), `docs/spec/epics/RM.md` (RM-02),
`docs/spec/00-overview.md` (shared requirements), `docs/design/erd-review.md` item 14, IN-01 to
IN-03-RX designs.

## Intent

An owner is warned before supplies run out or go off, so they can restock or check them in time.
Each supply has an optional low-stock threshold in its own unit. When its usable quantity reaches or
falls below that threshold, the supply shows Low stock, and one alert is raised for that low-stock
episode. Each dated batch with stock raises one "expiring soon" alert, 7 or 30 days ahead, and one
"expired" alert once it has expired.

A supply can be archived once it holds no stock. Archiving ends its alerts and keeps its history.

## Split (owner's call, 14 Dec 2026)

- **IN-04** (this design) covers the phone data layer:
  - the threshold and expiry-lead settings;
  - archive;
  - the stored alert episodes, opened and resolved on every inventory write and in the reminder pass;
  - the Low stock and "expires soon" status on the supply.
- **RM-02-IN** (next ticket; the row RM-02's design already added, depending on IN-04 and RM-02)
  turns open alerts into reminders through the RM-02 engine: inbox items
  and phone notifications at the owner's daily reminder time (`dateOnlyDeliveryTime`, default 09:00).
  It does this for low stock as well, by the owner's choice. That ticket also covers inbox items that
  belong to no pet, the `reminder_schedules.inventory_alert_id` link, and the runner's watch list.
  IN-04 isn't marked Done until RM-02-IN lands (CLAUDE.md: split a missing integration adapter
  into a linked subtask).
  - RM-04's design says the inbox "needs no change" for inventory alerts, but `InboxItem` requires
    `petId` and `petName` and a supply alert has no pet. RM-02-IN settles that conflict.
- **IN-04-APP** covers the screens: threshold and lead fields on the supply form, the Low stock and
  expiring badges, and Archive.

## Goals, non-goals, anti-goals

- Goals:
  - One alert per low-stock episode, and none repeated while the supply is still low.
  - One expiring alert and one expired alert per batch.
  - Alerts resolve when they stop being true.
  - One household alert per supply, however many pets share it.
- Non-goals:
  - Delivering alerts (RM-02-IN).
  - Un-archiving a supply. The spec doesn't ask for it; a new supply can be added instead.
  - Alerts for batches with unknown expiry.
- Anti-goals:
  - An alert never records a use, disposal or adjustment. Nothing changes stock automatically.
  - No dose or unit conversion. The threshold is in the supply's own unit.
  - Alerts never mention health or pet details. Lock-screen text is RM-02-IN's, and generic.

## Approaches

- **Chosen: stored alert episodes, refreshed by one function.**
  - `inventory_alerts` (ERD) holds one row per low-stock episode and one row per batch for each of
    expiring and expired.
  - `refreshInventoryAlerts` opens and resolves rows, and is safe to run any number of times. It runs
    inside every inventory write, scoped to that supply, and at the start of the reminder pass for
    every supply, next to the dose generation already there. The pass runs when the app comes to the
    foreground and after watched writes, which covers changes driven by the date.
  - Low stock is still worked out on read for display. The stored episode only decides whether an
    alert is due.
- Rejected:
  - **Derive everything on read.** "One alert per episode" and "one expired alert per batch" need a
    memory of what already fired.
  - **Refresh only in the reminder pass.** The spec says to evaluate low stock on balance changes.
  - **A separate inventory timer.** It would duplicate the reminder runner.

## Data (migration 0017)

`inventory_alerts`, mirroring the PostgreSQL baseline (`20261123132746_erd_schema`) with the
SQLite conversions in CLAUDE.md.

- Columns:
  - `id`, `owner_id`, `item_id`;
  - `batch_id`, which can be NULL;
  - `type` (`LOW_STOCK`, `EXPIRING`, `EXPIRED`);
  - `episode_number` (≥ 1; always 1 for batch alerts);
  - `opened_at`, `resolved_at` (can be NULL), `created_at` and `updated_at`.
- Constraints and indexes:
  - `UNIQUE (owner_id, id)`.
  - `CHECK ((type = 'LOW_STOCK') = (batch_id IS NULL))`.
  - FK `(owner_id, item_id)` → `inventory_items`, and FK `(owner_id, item_id, batch_id)` →
    `stock_batches`.
  - `UNIQUE (batch_id, type)`.
  - Partial unique `(item_id) WHERE type = 'LOW_STOCK' AND resolved_at IS NULL`: one open episode per
    supply.
  - Partial unique `(item_id, episode_number) WHERE type = 'LOW_STOCK'`.
- No `change_log` row for opening or resolving an alert. Alerts derive from logged changes, as
  reminder occurrences do (RM-02's reconcile).
- No FK from `reminder_schedules.inventory_alert_id` yet. Adding one means rebuilding that table
  (see 0010), so RM-02-IN's repository checks it instead.
- FN-02 account deletion must delete `inventory_alerts` before batches and items. Add this to
  0015's note.

## Contract (`inventory` in `src/data`)

- **Item fields.** `InventoryItem` gains:
  - `lowStockThreshold: number | null`, in the supply's unit;
  - `expiryLeadDays: 7 | 30`;
  - `lowStock: boolean`. It is true when the supply isn't archived, the threshold is set and
    `usableQuantity <= threshold`, so a zero threshold means "out of usable stock". It is derived on
    read, like `usableQuantity`. An archived supply is never low stock: archiving needs zero stock,
    so otherwise every archived supply with a threshold would show Low stock, and the alert rules
    leave archived supplies out too.
  - `archivedAt: string | null`. `get` already reads archived supplies, and the app needs to show
    them as read-only.
- **`StockBatch` gains `expiresSoon: boolean`.** It is true when the batch isn't expired, has a date,
  and today (owner-local) is on or after `expiresOn − expiryLeadDays`. `status` keeps IN-02's values,
  so existing screens don't change.
- **`create`** takes `lowStockThreshold?` and `expiryLeadDays?`.
  - The threshold is a number or the decimal text as typed, under IN-01's quantity rule: 0 or more,
    at most 3 decimals, whole numbers for discrete units, up to 999,999,999.999. It is left empty
    (`null`) when not sent.
  - `expiryLeadDays` is 7 or 30, with 7 as the default (the column default).
- **`update`** takes:
  - `lowStockThreshold?: number | string | null` (`null` clears it);
  - `expiryLeadDays?`.
  - Each bumps `version` and is listed in the change log (`lowStockThreshold`, `expiryLeadDays`),
    after IN-01's fields.
  - IN-01's error order stays the same.
- **`archive({ id, version })`**:
  - An unknown, another owner's or already archived supply is `NOT_FOUND`.
  - A stale version is `CONFLICT` with `details.current`.
  - A supply with physical stock is `VALIDATION_FAILED` on `id`, with "This supply still has stock.
    Use, dispose of or adjust it to 0 before archiving." (`ARCHIVE_NOT_EMPTY_MESSAGE`). The
    precedent is VC-03's id-keyed "Only a current treatment can be stopped.".
  - It sets `archived_at`, bumps `version`, logs `inventory_item.archived` with fields
    `["archivedAt"]`, resolves the supply's open alerts, and returns the item.
  - The ledger, pet links and prescription links all stay.
  - Every write on an archived supply is already `NOT_FOUND`, and `list` already leaves archived
    supplies out.
- Field errors:
  - Threshold: IN-01's quantity messages on `lowStockThreshold`.
  - Lead: "Choose 7 or 30 days." on `expiryLeadDays` (`EXPIRY_LEAD_MESSAGE`).
  - A wrong type is a shape error (`INVALID`).
- Not in the contract: an alert list. RM-02-IN exposes alerts through the inbox. Tests read the
  table.

## Alert rules (`refreshInventoryAlerts(c, deps, ownerId, itemId?)`)

`today` is the owner's local date (`ownerToday`), and `now` is the write's instant.

- **Low stock, per supply:**
  - It opens when the supply isn't archived, the threshold is set, `usable_milli <= threshold_milli`,
    and no episode is open. The new episode's `episode_number` is the highest so far + 1.
  - It resolves (`resolved_at = now`) when the threshold is cleared, usable stock rises above the
    threshold, or the supply is archived.
  - Editing the threshold re-evaluates: an open episode stays open while the supply is still low.
  - Usable quantity can also fall because a batch expired, so the pass catches that.
- **Expiring, per batch:**
  - It opens when `remaining_milli > 0`, `expires_on` is set, the supply isn't archived,
    `expires_on − lead ≤ today ≤ expires_on`, and the batch has never had an EXPIRING row.
  - It resolves when the batch is emptied or expires (the expired alert takes over), or the supply is
    archived.
  - A lead change after it opened leaves it open; the alert was true when it was raised.
- **Expired, per batch:**
  - It opens when `remaining_milli > 0`, `expires_on < today`, the supply isn't archived, and the
    batch has never had an EXPIRED row.
  - An already expired restock (IN-02 `confirmExpired`) opens it straight away, and never has an
    expiring alert.
  - It resolves when the batch is emptied (disposed, adjusted or used down to 0) or the supply is
    archived.
- **Once per batch.** A batch alert that resolved never reopens, even if a reversal puts stock back
  (`UNIQUE (batch_id, type)`). The batch still shows `EXPIRED` and `expiresSoon` on read.
- Unknown expiry never alerts.
- Time zone or date changes need no special handling: the next refresh uses the current owner
  date.
- **Where it runs:**
  - Every inventory write calls it for that supply. These are `create`, `update`, `restock`, `use`,
    `dispose`, `adjust`, `reverse` and `archive`, and each adds `inventory_alerts` to its write
    tables.
  - `reconcile` calls it for every supply after its zone check, before the dose generation, and adds
    `inventory_alerts` to its write tables.
  - A pet's archive doesn't touch supply alerts. They are household alerts.

## Our calls

- `lowStock`, `expiresSoon` and `archivedAt` were added to the contract for the dashboard. Episodes
  stay internal.
- Archive with stock is a field error, not a conflict.
- There is no un-archive.
- Batch alerts never reopen.
- No change log entries for alerts.
- `expiresSoon` uses the supply's current lead.
- `lowStock` is false on an archived supply (builder check).
- Delivery reuses the existing `RM-02-IN` row instead of adding a new ticket (builder check).
- Backlog:
  - `IN-03` and `IN-03-RX` → Done (merged 14 Dec 2026);
  - `IN-04` → In Progress;
  - `RM-02-IN` stays as it is (Proposed; depends on IN-04 and RM-02);
  - add `IN-04-APP` (Task; depends on IN-04 and
    IN-03-APP).

## Edge cases

- **Zero threshold:** low only at 0 usable.
- **Threshold above the cap:** a field error.
- **Discrete unit with a fractional threshold:** a field error.
- **Shared supply:** one row per supply or batch, never one per pet.
- **Use, dispose or adjust to exactly the threshold:** low, because the check is "reaches or falls
  below".
- **Reversal of a use that lifts stock above the threshold:** the episode resolves, and a later drop
  opens episode n+1.
- **Concurrent writes:** each refresh runs inside its write, and the partial unique index stops a
  second open episode.
- **Archive of a supply with only expired stock:** physical stock isn't 0, so it's refused until the
  owner disposes of it.

## Left to the builder

- Splitting the refresh queries (per supply versus all supplies).
- Test file names and fixtures.
- Whether `refreshInventoryAlerts` lives in a new `inventory/alerts.ts`.

# IN-02 — Add stock and track expiry batches

Date: 13 Dec 2026 · Status: approved 13 Dec 2026 · Ticket: IN-02 · Branch: `IN-02-add-stock` ·
Spec: `docs/spec/epics/IN.md` (IN-02), `docs/spec/00-overview.md` (shared requirements),
`docs/design/erd-and-flows.md` §3 (household inventory), IN-01 design
(`2026-12-11-in-01-register-supplies-design.md`).

## Intent

An owner records restocks as batches, each with an optional label and expiry date, so they can see
which supplies are still usable. IN-02 delivers the phone data layer only; the screens are
`IN-02-APP`.

## Approach

IN-01 already created the whole ledger (`stock_batches`, `stock_transactions` with type `RESTOCK`,
`stock_entries`, and the trigger that keeps `remaining_milli`). So IN-02 needs **no migration**:
one new repository action, a shared expiry rule in `@pawcare/core`, and richer reads. Expiry status
is derived when data is read, never stored (CLAUDE.md: physical/usable stock is derived). The other
options, a stored `expired` flag or a status column refreshed at midnight, would store derived state
and go stale when the date changes, so they don't fit.

## Contract (`inventory` in `src/data`)

- `restock({ itemId, quantity, batchLabel?, expiresOn?, confirmExpired? })` writes, in one
  transaction: a new `stock_batches` row, a `RESTOCK` transaction (`request_key` = its own ID, as in
  IN-01), its single positive entry (the trigger raises the batch balance), and a `change_log` row
  (`stock_transaction`, created; field names only). Returns the item with its batches, as `get` does.
  - Every restock makes a new batch, even with the same label (and the same or a different expiry).
  - `quantity` follows the IN-01 quantity rule, but must be **> 0**.
  - `batchLabel`: trimmed, 1–100 characters, optional.
  - `expiresOn`: plain `YYYY-MM-DD`, optional (none means "Unknown").
  - An already expired date (before today in the owner's zone) without `confirmExpired: true` is a
    field error on `expiresOn` that asks for confirmation; with it, the batch is saved and counts as
    expired. `confirmExpired` with a usable or missing date is ignored.
- `InventoryItem` (from `get`, `list`, `create`, `update`, `restock`) gains `usableQuantity`, next to
  `physicalQuantity`.
- `get(id)` also returns `batches`: `{ id, batchLabel, expiresOn, remainingQuantity, status }` where
  `status` is `USABLE`, `EXPIRED` or `UNKNOWN_EXPIRY`. *Our call:* batches at 0 are left out (an
  empty opening batch, or later one used up in IN-03). Sorted by expiry (earliest first, unknown
  last), then created time, then ID, matching the IN-03 deduction order. `list` doesn't return
  batches.

## Rules (`packages/core/src/inventory-rules.ts`)

- `batchExpiryStatus(expiresOn, today)`: no date → `UNKNOWN_EXPIRY`; `expiresOn < today` →
  `EXPIRED`; otherwise `USABLE`. A batch expires at the start of the day after its expiry date in the
  owner's zone, so a batch is still usable on its expiry date. `today` is
  `localDate(owner.time_zone, now)`, using the data layer's clock.
- Physical quantity = sum of all batches. Usable quantity = sum of batches that are not `EXPIRED`
  (Unknown counts as usable, without implying it is safe).
- Unit and quantity rules are IN-01's; no unit or dose conversion.

## Errors, in order (as IN-01)

1. Shape (`VALIDATION_FAILED`): unknown keys, wrong types, missing `itemId` or `quantity`.
2. `NOT_FOUND`: a malformed, unknown or another owner's item, or an archived one (read-only).
3. Field rules (`VALIDATION_FAILED`, all together): quantity, label, date, expired confirmation.

No `version` on restock. *Our call:* adding stock doesn't edit the item's details, so it doesn't
bump the item's `version` or `updated_at`; ledger writes can't conflict (each makes its own batch).

## Edge cases → behaviour

- Same label, different expiry: two batches, each with its own status.
- No expiry: `UNKNOWN_EXPIRY`, counted as usable.
- Product returned: no purchase/return handling; IN-03's audited adjustment covers it.
- Date change crossing midnight: status is computed at read time from the clock and zone, so a read
  after midnight shows the batch as expired. Re-running the live query at midnight belongs to the
  screens (`IN-02-APP`).
- Owner changes their zone: today changes with it; nothing stored changes.

## Out of scope

Use, disposal, corrections and reversals (IN-03); thresholds, expiry alerts and archiving items
(IN-04); screens (`IN-02-APP`). *Our call:* `create` keeps IN-01's contract (the opening batch has no
label or expiry); stock with an expiry is recorded with `restock`.

## Notes for IN-02-APP (screens)

Found by the IN-02 spec check; the data layer can't do these, so the screens must.

- **Midnight refresh.** Expiry status is worked out at read time, but `useLiveQuery` only re-reads
  after a write. An item screen left open past midnight (owner's zone) would still show a batch as
  Usable and count it in usable quantity. Re-read at the owner's next local midnight, as Care Due
  does with `nextLocalMidnight` (`@pawcare/core`), and when the app returns to the foreground.
- **Time zone change.** Status and usable quantity depend on `owners.time_zone`, so the inventory
  screens' `useLiveQuery` should watch `owners` as well as the inventory tables; otherwise a zone
  change in settings doesn't re-read them.
- **Double tap.** The phone takes no request IDs, so every `restock` call that commits makes its own
  batch: a second tap adds the stock twice. Disable the submit button from the first tap until the
  call settles, and keep the entered values on error. After the expired-date confirmation, resend
  the same values with `confirmExpired: true` once.

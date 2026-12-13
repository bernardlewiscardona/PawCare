# IN-03 — Record use, disposal, and stock corrections

Date: 13 Dec 2026 · Status: approved 13 Dec 2026 · Ticket: IN-03 · Branch: `IN-03-record-use` ·
Spec: `docs/spec/epics/IN.md` (IN-03), `docs/spec/00-overview.md` (shared requirements),
`docs/design/erd-review.md` item 16, IN-01 and IN-02 designs
(`2026-12-11-in-01-register-supplies-design.md`, `2026-12-13-in-02-add-stock-design.md`).

## Intent

An owner records what was used, thrown away or miscounted, and undoes an entry made by mistake, so
the quantities on the phone match the supplies in the house. IN-03 delivers the phone data layer
only; the screens are `IN-03-APP`.

## Approaches

- **Chosen: new ledger actions on IN-01's tables, no migration.** `stock_transactions` already has
  `reason`, `pet_id`, `prescription_id` and a UNIQUE `reverses_transaction_id` (so an entry is
  reversed at most once), `stock_entries` already accepts `USE`/`DISPOSE` (negative) and
  `ADJUST`/`REVERSE` (either sign), and `stock_batches.remaining_milli >= 0` stops any balance going
  below zero. Every action is one transaction with one or more entries; the trigger moves the batch
  balances.
- Rejected: editing or deleting earlier transactions (the ledger is immutable by spec and by trigger).
- Rejected: one batch per use only, as the Figma "Record use" sheet draws it. The spec's default is
  earliest expiry first across batches, so the contract supports both: a chosen batch, or none.

## Contract (`inventory` in `src/data`)

Each write runs in one `db.write`, adds a `change_log` row (`stock_transaction`, field names only),
and returns the item with its batches, as `get` does. `request_key` is the transaction's own ID, as
in IN-01/IN-02.

- `use({ itemId, quantity, batchId?, petId?, prescriptionId? })` — a `USE` transaction.
  - `quantity`: the IN-01 quantity rule, **> 0**, in the item's unit (no conversion).
  - With `batchId`: taken from that batch only. An expired batch is a field error (consumption never
    takes expired stock; dispose of it instead).
  - Without: taken from usable batches (not `EXPIRED`) in IN-02's batch order — earliest expiry
    first, unknown expiry last, then created time, then ID — spanning as many batches as needed,
    one entry per batch.
  - Not enough usable stock (in the batch, or in total) → `CONFLICT` with `details.current` = the
    item with its batches, so the screen shows the refreshed balance. Nothing is written.
  - `petId`: the owner's pet, linked to this item and not archived.
  - `prescriptionId`: the owner's prescription, not voided, linked to this item; when `petId` is
    also given, it must be that pet's prescription. A stopped prescription is allowed.
- `dispose({ itemId, batchId, quantity, reason })` — a `DISPOSE` transaction on one batch, expired or
  not. `quantity` > 0 and ≤ the batch's balance (more → `CONFLICT`, as above).
- `adjust({ itemId, batchId, change, reason })` — an `ADJUST` transaction on one batch. `change` is a
  signed quantity (`"-2"`, `"+1.5"`, `3`), not zero, and the batch can't end below zero (→
  `CONFLICT`). The Figma sheet asks for "Change (±)".
- `reason` (dispose, adjust): trimmed, 1–500 characters, required.
- `reverse({ itemId, transactionId })` — a `REVERSE` transaction linked to the target, with one
  entry per target entry: same batch, opposite sign.
  - Reversible: `RESTOCK`, `USE`, `DISPOSE`, `ADJUST`. Not `OPENING` (correct it with an adjustment)
    and not a `REVERSE` → field error.
  - Already reversed → `CONFLICT` "This entry was already reversed."
  - A batch that would go below zero (e.g. a restock already partly used) → `CONFLICT` "Reversing
    this entry would take a batch below zero. Record an adjustment instead." Nothing is written.
  - Adding back to a batch that has since expired is allowed; it lands as expired stock.
- `activity({ itemId, limit?, cursor? })` — the item's transactions, newest first (`recorded_at`
  desc, ID desc), page 20 by default and 100 at most, as other lists. Each entry: `id`, `type`,
  `quantity` (signed total), `recordedAt`, `reason`, `petId`, `prescriptionId`,
  `reversesTransactionId`, `reversedByTransactionId`, and `batches` (`batchId`, `batchLabel`,
  signed `quantity`). Readable for archived items too (history).

## Errors, in order (as IN-01/IN-02)

1. Shape (`VALIDATION_FAILED`): unknown keys, wrong types, missing required keys.
2. `NOT_FOUND`: a malformed, unknown or another owner's item, batch (of this item), pet,
   prescription or transaction (of this item); an archived item for writes; an archived pet; a
   voided prescription.
3. Field rules (`VALIDATION_FAILED`, all together): quantity/change, reason, expired batch, pet not
   linked, prescription not linked or of another pet, non-reversible entry.
4. Stock (`CONFLICT` with `details.current`): not enough stock, already reversed, reversal blocked.

## Our calls

- These writes don't bump the item's `version` or `updated_at`, as restock in IN-02.
- An archived item is read-only (`NOT_FOUND` for writes), as in IN-02.
- No request keys on the phone (a local write commits or throws), so a double tap would record twice:
  the screens disable submit until the call settles (`IN-03-APP`).
- Logging a dose Taken (VC-03) never deducts stock; a test proves it writes no stock transaction.
- The allocation (which batches a use takes from) is a pure rule in `@pawcare/core`.
- *Found in review:* no data-layer contract sets `prescriptions.inventory_item_id` yet (VC-02 left
  the link to "the inventory story"; IN-01 added only the same-owner trigger). Until `IN-03-RX`
  lets `prescriptions.create`/`update` set it (same owner, item not archived, no unit implication,
  as VC-02 asks), a use with `prescriptionId` is refused as not linked. IN-03 stays out of Done until
  then, as CLAUDE.md asks for a missing integration.

## Edge cases → behaviour

- Partial package use: any quantity the IN-01 rule allows (decimals for GRAM/MILLILITER; whole
  numbers for PIECE/TABLET/CAPSULE/SACHET).
- Mismatched medication units: the quantity is always in the item's unit; nothing is converted.
- Double tap: `IN-03-APP` (above).
- Archived linked pet: `NOT_FOUND` for a new use; earlier entries keep their pet.
- Reversal of a used restock: blocked; an explicit adjustment is required.
- Two uses that together exceed the stock: writes are serialized; the second sees the first's
  balance and gets `CONFLICT` with the refreshed item.

## Out of scope

Thresholds, alerts and archiving items (IN-04, RM-02-IN); screens (`IN-03-APP`).

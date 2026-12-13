# IN-01 — Register household pet supplies

Date: 11 Dec 2026 · Status: approved 11 Dec 2026 · Ticket: IN-01 · Branch: `IN-01-register-supplies` ·
Spec: `docs/spec/epics/IN.md` (IN-01), `docs/spec/00-overview.md` (shared requirements),
`docs/design/erd-and-flows.md` §3 (household inventory ERD and constraints), `docs/decisions.md`
(11 Dec 2026: inventory belongs to the owner's household; an item can be linked to several pets).

## Intent

An owner registers a household supply (food, medication, supplement or other supply) with the unit
they count it in, an opening quantity and the pets that use it, so later stories can track stock
(IN-02 restocks and expiry, IN-03 use and corrections, IN-04 alerts). IN-01 delivers the phone data
layer only; the screens are `IN-01-APP`.

## Contract (`inventory` in `src/data`)

- `create({ name, category, unit, initialQuantity?, petIds? })` writes, in one transaction: the
  item, its pet links, an opening batch, an `OPENING` transaction with its single entry, and the
  change log. `initialQuantity` defaults to 0 (the Figma form starts every item at 0; the spec takes
  a quantity: both work). A zero opening still writes the batch and a zero entry (ERD: "zero-opening
  implementation").
- `get(id)` and `list({ petId?, limit?, cursor? })` return `InventoryItem`:
  `{ id, name, category, unit, pets: [{ id, name, archived }], physicalQuantity, version,
  createdAt, updatedAt }`. `pets` is sorted by name, then ID. `physicalQuantity` sums every batch;
  usable quantity and batches arrive with IN-02. `list` is sorted by name (case-insensitive), then
  ID, default 20 / max 100, with `nextCursor`; `petId` (archived pets allowed) lists the items linked
  to that pet. Archived items (IN-04) are left out.
- `update({ id, version, name?, category?, petIds?, unit? })` changes the name, category and pet
  links (`petIds` replaces the set). The unit never changes, because every item has its `OPENING`
  transaction from creation: the same unit sent back counts as no change (a whole form can be
  resent); a different one is a field error on `unit`. An edit that changes nothing writes nothing
  and keeps the version.

## Rules (`packages/core/src/inventory-rules.ts`)

- Name: trimmed, 1–150 characters (code points). Duplicates allowed.
- Category: `FOOD`, `MEDICATION`, `SUPPLEMENT`, `SUPPLY`.
- Unit: `PIECE`, `TABLET`, `CAPSULE`, `SACHET` (whole numbers only), `GRAM`, `MILLILITER`.
- Quantity: a number or a decimal string, checked on its decimal text so nothing is rounded:
  0 or more, at most 3 decimal places, whole for discrete units (`1.0` tablet is whole), at most
  999,999,999.999 (the server's `Decimal(12, 3)`). No unit or dose conversion of any kind.
- Pets: none, one or several; a repeated ID counts once.

## Errors, in order

1. Shape (`VALIDATION_FAILED`): unknown keys, wrong types, missing required fields.
2. `NOT_FOUND`: a malformed, unknown or another owner's item, or (in `update`) an archived one, which is read-only; in `petIds`, a malformed, unknown or
   another owner's pet, or an archived pet that isn't already linked (an existing link to a pet
   archived later may be kept). `list({ petId })` with an unknown or another owner's pet.
3. `CONFLICT` with `details.current` for a stale `version`: "This item was changed elsewhere.
   Review the latest version and try again."
4. Field rules (`VALIDATION_FAILED`, all together).

## Storage (phone migration 0015)

Mirrors the parked server's inventory tables, with the CLAUDE.md conversions. Quantities are
`INTEGER` thousandths of the item's unit (`*_milli`), as weight is grams: the upload divides by 1,000.

- `inventory_items` (all server columns; `low_stock_threshold_milli` and `expiry_lead_days`
  (default 7) stay unused until IN-04), `inventory_pets`, `stock_batches`, `stock_transactions`,
  `stock_entries`. `inventory_alerts` is left to IN-04.
- Same-owner composite foreign keys everywhere; `stock_entries` copies the transaction's type and
  checks its sign (OPENING ≥ 0, RESTOCK > 0, USE/DISPOSE < 0, ADJUST/REVERSE ≠ 0).
- Triggers: the unit can't change; ledger rows can't be updated or deleted; a discrete unit's entry
  must be whole; each new entry adds its quantity to its batch (`remaining_milli`), which a `CHECK`
  keeps at 0 or more. SQLite has no deferred triggers, so the database itself keeps the cache equal
  to the ledger instead of checking at commit.
- `stock_transactions.request_key` is NOT NULL and unique per owner, as on the server. The phone has
  no client request IDs (a local write commits or throws), so it stores the transaction's own ID.
- `prescriptions.inventory_item_id` (0007, no foreign key) gets insert/update triggers requiring a
  same-owner item; a real foreign key would mean rebuilding `prescriptions`.
- `change_log` is rebuilt to accept `inventory_item` and `stock_transaction`.
- FN-02 must delete in FK order: entries, transactions, batches, pet links, items.

## Out of scope

Thresholds and expiry lead (IN-04), batches and restock (IN-02), use and corrections (IN-03),
archiving items (IN-04), reminders. The demo store's categories (Grooming, Other) and units
(g, kg, ml) differ from the spec; `IN-01-APP` follows the spec's lists.

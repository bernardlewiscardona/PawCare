# IN-03 Record Use, Disposal and Corrections Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can record use (earliest expiry first or from a chosen batch), dispose of and adjust a batch with a reason, reverse an entry once, and list an item's activity.

**Architecture:** No migration: IN-01's ledger (`stock_transactions` with `reason`, `pet_id`, `prescription_id`, UNIQUE `reverses_transaction_id`; `stock_entries`; the balance trigger; `remaining_milli >= 0`) already covers IN-03. Pure rules (signed quantity, reason, batch allocation) go in `@pawcare/core`. The new writes and the activity read live in a new `apps/mobile/src/data/inventory/stock-movements.ts` (the repository file is already 520 lines); `inventory-repository.ts` wires them into `InventoryRepository`.

**Tech Stack:** TypeScript, `@pawcare/core` (ESM, Vitest `*.spec.ts`), Expo app data layer over SQLite (Vitest `*.test.ts`, node SQLite via `openReadyTestData`).

**Spec:** `docs/superpowers/specs/2026-12-13-in-03-record-use-design.md` (and `docs/spec/epics/IN.md`, IN-03)

## Global Constraints

- No migration. The ledger is immutable: only INSERTs into `stock_transactions` / `stock_entries`; the trigger moves `remaining_milli`.
- No unit or dose conversion; quantities are in the item's unit, by IN-01's `toMilli` rule.
- Consumption never takes from an `EXPIRED` batch; "today" is `ownerToday(c, ownerId, deps)` (owner's zone).
- Default allocation order is IN-02's batch order: `ORDER BY expires_on IS NULL, expires_on, created_at, id`.
- Every write is one `db.write(WRITE_TABLES, …)` with one `change_log` row: `entityType: 'stock_transaction'`, `entityVersion: 1`, action `stock_transaction.use|dispose|adjust|reverse`, field names only. `request_key` = the transaction's own ID.
- Writes return `readItemDetail(c, ownerId, itemId, today)`. No item `version` / `updated_at` bump.
- Errors in order: shape (`VALIDATION_FAILED`) → `NOT_FOUND` (leaks nothing) → all field errors together (`VALIDATION_FAILED`) → stock `CONFLICT` with `details.current` = the item detail. A rejected write writes nothing.
- An archived item: writes `NOT_FOUND`; `activity` still reads it.
- Exact copy (exported from `stock-movements.ts` and re-exported from `src/data/index.ts`):
  - `NOT_ENOUGH_STOCK_MESSAGE = 'Not enough stock. Review the current balance and try again.'`
  - `ALREADY_REVERSED_MESSAGE = 'This entry was already reversed.'`
  - `REVERSAL_BLOCKED_MESSAGE = 'Reversing this entry would take a batch below zero. Record an adjustment instead.'`
  - `EXPIRED_BATCH_MESSAGE = 'This batch has expired. Dispose of it instead.'` (on `batchId`)
  - `PET_NOT_LINKED_MESSAGE = "This pet isn't linked to this supply."` (on `petId`)
  - `PRESCRIPTION_NOT_LINKED_MESSAGE = "This prescription isn't linked to this supply."` (on `prescriptionId`)
  - `PRESCRIPTION_OTHER_PET_MESSAGE = 'This prescription is for another pet.'` (on `prescriptionId`)
  - `NOT_REVERSIBLE_MESSAGE = "This entry can't be reversed. Record an adjustment instead."` (on `transactionId`)
- After editing core run `pnpm --filter @pawcare/core build` before mobile tests.
- Commit messages: `IN-03: <imperative summary>`, no Claude trailers.
- Done means: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` passes (`test:e2e` via `docker compose exec -T api pnpm test:e2e`).

## Review Focus

1. A default use whose order holds an expired batch between usable ones, plus an unknown-expiry batch → the expired one is skipped and unknown comes last. Pinned in Task 2.
2. A batch dated the owner's today when the UTC date is already tomorrow (or still yesterday) → usable for a use, judged in the owner's zone. Pinned in Task 2.
3. A use of exactly the whole usable balance → batches reach 0, drop out of `get`'s batches, `usableQuantity` 0; one more unit → `CONFLICT`. Pinned in Task 2.
4. Reversing a `USE` whose batch was later disposed to 0 → allowed (adds back); reversing a `RESTOCK` after part of it was used → blocked, nothing written; reversing a `REVERSE` or `OPENING` → field error. Pinned in Task 5.
5. Signed change edge input: `'0'`, `'-0'`, `'+0.000'`, `'--1'`, `'-0.5'` on TABLET, `'+ 1'` → field errors, never a write. Pinned in Task 1 and Task 3.

---

### Task 1: Core rules for signed quantities, reasons and allocation

**Files:**
- Modify: `packages/core/src/inventory-rules.ts`, `packages/core/src/index.ts`
- Test: `packages/core/src/inventory-rules.spec.ts`

**Interfaces:**
- Produces:
  - `toSignedMilli(value: string | number, unit: InventoryUnit): number | RuleError` — an optional leading `+`/`-` (string; a number's own sign), then `toMilli` on the rest; 0 → `{ error: 'Enter a change other than 0.' }`; a second sign or a space after the sign → `'Enter a quantity as a number.'`.
  - `normalizeStockReason(value: string): string | RuleError` — `normalizeOptionalText(value, 500, 'Enter a reason of 1–500 characters.')`.
  - `allocateUse(batches: readonly { id: string; remainingMilli: number }[], milli: number): { batchId: string; milli: number }[] | null` — takes from the batches in the order given (the caller passes usable batches in batch order), skips 0 balances, returns `null` when their sum is below `milli`.

- [ ] **Step 1: Write the failing tests**

```ts
describe('toSignedMilli', () => {
  it('reads a signed change', () => {
    expect(toSignedMilli('-2', 'TABLET')).toBe(-2000);
    expect(toSignedMilli('+1.5', 'GRAM')).toBe(1500);
    expect(toSignedMilli(' 3 ', 'GRAM')).toBe(3000);
    expect(toSignedMilli(-0.25, 'MILLILITER')).toBe(-250);
  });
  it('refuses zero, a second sign and halves of whole units', () => {
    for (const v of ['0', '-0', '+0.000', 0])
      expect(toSignedMilli(v, 'GRAM')).toEqual({ error: 'Enter a change other than 0.' });
    expect(toSignedMilli('--1', 'GRAM')).toEqual({ error: 'Enter a quantity as a number.' });
    expect(toSignedMilli('+ 1', 'GRAM')).toEqual({ error: 'Enter a quantity as a number.' });
    expect(toSignedMilli('-0.5', 'TABLET')).toEqual({ error: 'This unit counts whole items. Enter a whole number.' });
  });
});
describe('normalizeStockReason', () => {
  it('trims and requires 1–500 characters', () => {
    expect(normalizeStockReason('  Spilled ')).toBe('Spilled');
    expect(normalizeStockReason('   ')).toEqual({ error: 'Enter a reason of 1–500 characters.' });
    expect(normalizeStockReason('x'.repeat(501))).toEqual({ error: 'Enter a reason of 1–500 characters.' });
  });
});
describe('allocateUse', () => {
  const b = (id: string, remainingMilli: number) => ({ id, remainingMilli });
  it('takes from the batches in order, spanning as many as needed', () => {
    expect(allocateUse([b('a', 2000), b('z', 0), b('c', 5000)], 4500)).toEqual([
      { batchId: 'a', milli: 2000 },
      { batchId: 'c', milli: 2500 },
    ]);
    expect(allocateUse([b('a', 2000)], 2000)).toEqual([{ batchId: 'a', milli: 2000 }]);
  });
  it('returns null when there is not enough', () => {
    expect(allocateUse([b('a', 2000)], 2001)).toBeNull();
    expect(allocateUse([], 1)).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @pawcare/core exec vitest run src/inventory-rules.spec.ts`
Expected: FAIL (`toSignedMilli` is not exported)

- [ ] **Step 3: Implement the three functions in `inventory-rules.ts` and export them from `index.ts`.**

- [ ] **Step 4: Run to verify it passes, then build core**

Run: `pnpm --filter @pawcare/core exec vitest run src/inventory-rules.spec.ts && pnpm --filter @pawcare/core build`
Expected: PASS, build succeeds

- [ ] **Step 5: Commit** — `git commit -m "IN-03: Add the signed change, reason and allocation rules"`

---

### Task 2: Record use

**Files:**
- Create: `apps/mobile/src/data/inventory/stock-movements.ts`
- Modify: `apps/mobile/src/data/types.ts` (after `RestockInput`), `apps/mobile/src/data/index.ts`, `apps/mobile/src/data/inventory/inventory-input.ts`, `apps/mobile/src/data/inventory/inventory-repository.ts`, `apps/mobile/src/data/inventory/inventory-test-setup.ts`
- Test: `apps/mobile/src/data/inventory/inventory-use.test.ts`

**Interfaces:**
- Consumes: Task 1's `allocateUse`, `toPositiveMilli` (IN-02); `readItemDetail`, `isArchived` (export it), `WRITE_TABLES` (export it) from `inventory-repository.ts`; `ownerToday` from `../care-records/care-record`.
- Produces:
  - `types.ts`: `UseStockInput { itemId: string; quantity: number | string; batchId?: string; petId?: string; prescriptionId?: string }`.
  - `parseUseStockInput(input: unknown): UseStockInput` (keys: itemId, quantity required; batchId, petId, prescriptionId optional strings).
  - `stock-movements.ts`: `loadWritableItem(c, ownerId, itemId, today): Promise<InventoryItemDetail>` (`NOT_FOUND` for unknown/malformed/other owner/archived), `readBatch(c, ownerId, itemId, batchId): Promise<{ id: string; expires_on: string | null; remaining_milli: number } | undefined>` (malformed ID → `undefined`), `insertTransaction(c, deps, row: { ownerId; itemId; type: 'USE' | 'DISPOSE' | 'ADJUST' | 'REVERSE'; reason?: string | null; petId?: string | null; prescriptionId?: string | null; reversesTransactionId?: string | null; entries: { batchId: string; milli: number }[] }): Promise<string>` (signed `milli`; returns the transaction ID; inserts the transaction then one entry per batch), `recordUse(c, deps, ownerId, dto: UseStockInput): Promise<InventoryItemDetail>`.
  - `InventoryRepository.use(input: UseStockInput): Promise<InventoryItemDetail>` → `db.write(WRITE_TABLES, (c) => recordUse(…))` after `parseUseStockInput`.
  - Messages in Global Constraints, exported from `stock-movements.ts` (re-exported from `index.ts`). `stock-movements.ts` and `inventory-repository.ts` import each other's functions only (no top-level use), so the cycle is safe.
  - Test helpers in `inventory-test-setup.ts`: `ledgerCounts(db): Promise<Record<'stock_batches' | 'stock_transactions' | 'stock_entries' | 'change_log', number>>` (move the restock test's local `counts` here and use it there), `linkPrescription(db, prescriptionId: string, itemId: string)` (SQL `UPDATE prescriptions SET inventory_item_id = ?`; the contract can't link one yet), `voidRecord(db, recordId)` (SQL on `care_records`: `status = 'VOIDED'`, `voided_at`, `void_reason`).

Rules in `recordUse`, in order: `loadWritableItem`; `batchId` given and not this item's batch → `NOT_FOUND`; `petId` not the owner's or archived → `NOT_FOUND`; `prescriptionId` not the owner's, or its care record `VOIDED` → `NOT_FOUND`. Field errors together: quantity (`toPositiveMilli`), expired chosen batch (`EXPIRED_BATCH_MESSAGE` on `batchId`), pet not in `inventory_pets` for this item (`PET_NOT_LINKED_MESSAGE`), prescription's `inventory_item_id` ≠ item (`PRESCRIPTION_NOT_LINKED_MESSAGE`), else `petId` given and ≠ prescription's `pet_id` (`PRESCRIPTION_OTHER_PET_MESSAGE`). Then stock: with a batch, its `remaining_milli` < quantity → `conflict(NOT_ENOUGH_STOCK_MESSAGE, detail)`; without, `allocateUse(usable batches in batch order, milli)` null → same. Insert `USE` with negative entries; change log fields `quantity` plus `batchId` / `petId` / `prescriptionId` when sent.

- [ ] **Step 1: Write the failing tests** in `inventory-use.test.ts` (setup: `setupInventory()`, a GRAM item "Kibble" linked to Rex, batches via `addBatch`; NOW is `2026-12-11T02:00:00Z`, Manila, today `2026-12-11`):
  - `takes from the earliest expiry first, skipping expired and leaving unknown expiry last` — batches A 2027-01-31 (3 g), X 2026-12-10 (5 g, expired), B 2027-03-01 (4 g), U no date (10 g); `use({ itemId, quantity: '8' })` → `get` batches: A gone, B gone, U 9, X 5 (still listed, `EXPIRED`); `physicalQuantity` 14, `usableQuantity` 9; one `USE` transaction with entries A −3000, B −4000, U −1000; `change_log` action `stock_transaction.use`, fields `["quantity"]`.
  - `takes only from the chosen batch` — `batchId: B` with quantity 2 → B 2, A unchanged.
  - `uses a batch dated the owner's today` — batch dated `2026-12-11`, repository built with `now` `2026-12-11T17:00:00Z` (12 Dec in Manila) refuses it as expired (`EXPIRED_BATCH_MESSAGE`), and at NOW it's taken.
  - `uses the whole usable balance, then refuses one more` — quantity 17 (A+B+U) → `usableQuantity` 0, batches show only X; next `use` of `'0.001'` → `CONFLICT`, `message` `NOT_ENOUGH_STOCK_MESSAGE`, `details.current` equals `get(itemId)`; `ledgerCounts` unchanged by the rejected call.
  - `refuses more than the chosen batch holds, with the refreshed balance` — `batchId: A`, quantity 4 → `CONFLICT` with `details.current.batches`.
  - `lets only the allowable one of two concurrent uses through` — 10 g usable; `Promise.allSettled([use 6, use 6])` → one fulfilled (`usableQuantity` 4), one rejected `CONFLICT` with `details.current.usableQuantity` 4.
  - `records the pet and prescription it was for` — prescription for Rex (via `data.prescriptions.create`), `linkPrescription`; `use({ …, petId: rex.id, prescriptionId })` → transaction row has both IDs; fields `["quantity","petId","prescriptionId"]`.
  - `reports every field error together` — quantity `'0'`, expired `batchId` X, `petId` Mochi (not linked), prescription not linked → one `VALIDATION_FAILED` with `quantity`, `batchId`, `petId`, `prescriptionId`; nothing written. Separately a linked prescription for Mochi with `petId: rex.id` → `PRESCRIPTION_OTHER_PET_MESSAGE`; TABLET item with `'1.5'` → the whole-number error.
  - `answers not found for what it can't reach` — unknown, malformed, another owner's (`addOtherOwnerItem`) and archived item; another item's batch; another owner's or archived pet; voided or another owner's prescription → `NOT_FOUND`, nothing written.
  - `checks the shape first` — `{}`, `{ itemId: 1, quantity: [] , extra: 1 }`, `{ itemId, quantity: 1, batchId: 7 }` → `VALIDATION_FAILED` with `REQUIRED` / `INVALID` / `NOT_ALLOWED`.
  - `doesn't change the item's version` — `version` and `updatedAt` as before.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter mobile exec vitest run src/data/inventory/inventory-use.test.ts`
Expected: FAIL (`inventory.use` is not a function)

- [ ] **Step 3: Implement the types, parser, `stock-movements.ts` helpers, `recordUse`, the repository method and exports.** Read batches for the default allocation with `remaining_milli > 0 AND (expires_on IS NULL OR expires_on >= today)` in batch order.

- [ ] **Step 4: Run to verify it passes, plus the inventory suite**

Run: `pnpm --filter mobile exec vitest run src/data/inventory`
Expected: PASS

- [ ] **Step 5: Commit** — `git commit -m "IN-03: Record use earliest expiry first or from a chosen batch"`

---

### Task 3: Dispose and adjust

**Files:**
- Modify: `types.ts`, `index.ts`, `inventory-input.ts`, `stock-movements.ts`, `inventory-repository.ts`
- Test: `apps/mobile/src/data/inventory/inventory-dispose-adjust.test.ts`

**Interfaces:**
- Consumes: Task 1's `toSignedMilli`, `normalizeStockReason`; Task 2's `loadWritableItem`, `readBatch`, `insertTransaction`.
- Produces:
  - `DisposeStockInput { itemId: string; batchId: string; quantity: number | string; reason: string }`, `AdjustStockInput { itemId: string; batchId: string; change: number | string; reason: string }` (all keys required).
  - `parseDisposeStockInput`, `parseAdjustStockInput`; `recordDispose(c, deps, ownerId, dto)`, `recordAdjust(c, deps, ownerId, dto)`, both `Promise<InventoryItemDetail>`.
  - `InventoryRepository.dispose(input: DisposeStockInput)`, `InventoryRepository.adjust(input: AdjustStockInput)`, both `Promise<InventoryItemDetail>`.

Rules: item, then batch (`NOT_FOUND`); field errors together (quantity via `toPositiveMilli` / change via `toSignedMilli`; reason); then `remaining_milli - quantity < 0` (dispose) or `remaining_milli + change < 0` (adjust) → `conflict(NOT_ENOUGH_STOCK_MESSAGE, detail)`. Any batch, expired or not, and a batch at 0 for an adjust up. Change log fields `["batchId","quantity","reason"]` / `["batchId","change","reason"]`.

- [ ] **Step 1: Write the failing tests:**
  - `disposes of part of an expired batch with a reason` — X (expired, 5 g), quantity 2, reason `' Mouldy '` → X 3; transaction `DISPOSE`, `reason` `'Mouldy'`, entry −2000.
  - `disposes of a whole batch, which then drops out of the list`.
  - `refuses to dispose of more than the batch holds` → `CONFLICT` with `details.current`; nothing written.
  - `adjusts a batch down and up` — `change: '-2'` then `'+1.5'` → balances follow; `ADJUST` entries −2000, +1500.
  - `adjusts an emptied batch back up` — a batch used to 0, `change: 3` → 3 and listed again.
  - `refuses an adjustment below zero` → `CONFLICT`.
  - `reports every field error together` — dispose `quantity: '0'`, `reason: ' '` → both fields; adjust `change` each of `'0'`, `'-0'`, `'--1'`, `'+ 1'`, and on a TABLET item `'-0.5'` → field error on `change`.
  - `answers not found for what it can't reach` — unknown/archived/other owner's item; another item's batch; malformed batch ID.
  - `checks the shape first` — missing `reason`, `change: true`, unknown key.

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter mobile exec vitest run src/data/inventory/inventory-dispose-adjust.test.ts`; Expected: FAIL (`inventory.dispose` is not a function).

- [ ] **Step 3: Implement both actions.**

- [ ] **Step 4: Run** — `pnpm --filter mobile exec vitest run src/data/inventory`; Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "IN-03: Dispose of and adjust a batch with a reason"`

---

### Task 4: Activity read

**Files:**
- Modify: `types.ts`, `index.ts`, `stock-movements.ts`, `inventory-repository.ts`
- Test: `apps/mobile/src/data/inventory/inventory-activity.test.ts`

**Interfaces:**
- Produces:
  - `StockTransactionType = 'OPENING' | 'RESTOCK' | 'USE' | 'DISPOSE' | 'ADJUST' | 'REVERSE'`.
  - `StockActivityEntry { id: string; type: StockTransactionType; quantity: number; recordedAt: string; reason: string | null; petId: string | null; prescriptionId: string | null; reversesTransactionId: string | null; reversedByTransactionId: string | null; batches: { batchId: string; batchLabel: string | null; quantity: number }[] }` (signed quantities via `fromMilli`; `batches` in batch order).
  - `StockActivityQuery { itemId: string; limit?: number; cursor?: string }`, `StockActivityPage { data: StockActivityEntry[]; nextCursor: string | null }`.
  - `readActivity(c, ownerId, query): Promise<StockActivityPage>`; `InventoryRepository.activity(query: StockActivityQuery): Promise<StockActivityPage>` via `db.read`.

Order `recorded_at DESC, id DESC`; `parsePageQuery` for limit/cursor; a cursor not naming one of this item's transactions → `badCursor()`. Unknown / malformed / other owner's item → `NOT_FOUND`; archived item readable. `itemId` missing or not a string → `VALIDATION_FAILED`.

- [ ] **Step 1: Write the failing tests:**
  - `lists an item's entries newest first with their batches` — create (opening 5), `restock` 10 labelled `Lot 7`, `use` 12 (spans both batches), `dispose` with reason; each at a later `now` → types `DISPOSE, USE, RESTOCK, OPENING`; the `USE` has `quantity` −12 and two batches (the opening batch −5 first, `Lot 7` −7); `reason` on the `DISPOSE`; `reversedByTransactionId` null.
  - `pages 20 by default and up to 100, with an ID tiebreak` — 25 entries at the same instant → pages of 20 and 5 by descending ID; `limit: 101` → `VALIDATION_FAILED`; a cursor from another item → `CURSOR_MESSAGE`.
  - `reads an archived item's history`; `answers not found for another owner's, unknown or malformed item`.

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter mobile exec vitest run src/data/inventory/inventory-activity.test.ts`; Expected: FAIL.

- [ ] **Step 3: Implement `readActivity` and `activity`.** Read the page of transactions, then their entries joined to `stock_batches` for labels in one query (`transaction_id IN (…)`), and `reversedByTransactionId` from `stock_transactions.reverses_transaction_id`.

- [ ] **Step 4: Run** — `pnpm --filter mobile exec vitest run src/data/inventory`; Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "IN-03: List an item's stock activity"`

---

### Task 5: Reverse an entry

**Files:**
- Modify: `types.ts`, `index.ts`, `inventory-input.ts`, `stock-movements.ts`, `inventory-repository.ts`, `docs/design/erd-and-flows.md` (the "Household inventory on the phone" row)
- Test: `apps/mobile/src/data/inventory/inventory-reverse.test.ts`, plus one test in `apps/mobile/src/data/doses/dose-repository.test.ts`

**Interfaces:**
- Consumes: Task 2's `loadWritableItem`, `insertTransaction`; Task 4's `activity` (tests find transaction IDs with it).
- Produces: `ReverseStockInput { itemId: string; transactionId: string }`, `parseReverseStockInput`, `recordReverse(c, deps, ownerId, dto): Promise<InventoryItemDetail>`, `InventoryRepository.reverse(input: ReverseStockInput): Promise<InventoryItemDetail>`.

Rules: item (`NOT_FOUND`), transaction of this item (`NOT_FOUND`); type `OPENING` or `REVERSE` → field error `NOT_REVERSIBLE_MESSAGE` on `transactionId`; already reversed → `conflict(ALREADY_REVERSED_MESSAGE, detail)`; any batch whose `remaining_milli - entry` < 0 → `conflict(REVERSAL_BLOCKED_MESSAGE, detail)`. Insert `REVERSE` with `reverses_transaction_id` and one opposite-sign entry per original entry. A UNIQUE failure on `reverses_transaction_id` is the backstop, not the check. Change log fields `["transactionId"]`.

- [ ] **Step 1: Write the failing tests:**
  - `reverses a use back into the same batches` — a use spanning two batches, reversed → balances as before the use; `activity` shows the `USE` with `reversedByTransactionId` and the `REVERSE` with `reversesTransactionId`, quantity +, same batches.
  - `reverses a use even after its batch was emptied or expired` — use 2 from A, dispose the rest of A, reverse the use → A 2; a use from a batch that later expires (repository at a later `now`) reversed → lands as `EXPIRED`.
  - `reverses a restock, a disposal and an adjustment`.
  - `blocks reversing a restock that was partly used` → `CONFLICT` `REVERSAL_BLOCKED_MESSAGE`, `details.current`; `ledgerCounts` unchanged.
  - `reverses an entry only once` — second call → `CONFLICT` `ALREADY_REVERSED_MESSAGE`.
  - `won't reverse the opening entry or a reversal` → `VALIDATION_FAILED`, `NOT_REVERSIBLE_MESSAGE` on `transactionId`.
  - `answers not found for what it can't reach` — another item's transaction, another owner's, unknown, malformed; archived item.
  - `checks the shape first`.
  - In `dose-repository.test.ts`: `logging a dose Taken never touches stock` — link the prescription to an item with stock (SQL, as `linkPrescription`), log `TAKEN` → `stock_transactions` count and the item's `physicalQuantity` unchanged.

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter mobile exec vitest run src/data/inventory/inventory-reverse.test.ts`; Expected: FAIL (`inventory.reverse` is not a function). The dose test passes at once (behaviour already holds); record that as a ruling.

- [ ] **Step 3: Implement `reverse`; add to the ERD row:** "IN-03 (13 Dec 2026) needs no migration: use, disposal, adjustment and reversal are new transactions; a use takes from usable batches earliest expiry first; a reversal is linked once by `reverses_transaction_id` and is refused when a batch would go below zero."

- [ ] **Step 4: Run the full check**

Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && docker compose exec -T api pnpm test:e2e`
Expected: all pass

- [ ] **Step 5: Commit** — `git commit -m "IN-03: Reverse a stock entry once, blocked below zero"`; then set IN-03 to `In Review` in `docs/backlog.csv` and commit `IN-03: Mark IN-03 In Review`.

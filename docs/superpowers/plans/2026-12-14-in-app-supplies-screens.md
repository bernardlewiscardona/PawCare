# Supplies Screens on the Phone Data Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the Supplies list, add/edit form, supply page and its sheets from the demo store to `src/data` (IN-01-APP to IN-04-APP).

**Architecture:** Screens read through `useLiveQuery` and write through `data.inventory`. Everything checkable without rendering lives in `apps/mobile/src/lib/supplies/` and is tested with Vitest, against the real data layer (node SQLite) where it builds requests. Two small data-layer additions come first: `expiresSoon` on items and `includeEmptyBatches` on `get`.

**Tech Stack:** Expo SDK 58, React Native 0.88, Expo Router, TypeScript, Vitest (node), `@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-14-in-app-supplies-screens-design.md`

## Global Constraints

- Screens import data only from `@/data`; no screen reads `useStore` for supplies after this plan.
- Live reads watch `INVENTORY_TABLES = ['inventory_items', 'inventory_pets', 'stock_batches', 'stock_transactions', 'stock_entries', 'pets', 'owners', 'care_records', 'prescriptions']`.
- Quantities are sent as the text typed; no quantity rule is re-implemented in screens (empty input only disables a button).
- Every submit is disabled from tap until its call settles.
- Status is text (`StatusBadge` / row badges), never colour alone.
- Colours, spacing and type from `src/theme/tokens.ts`; components from `src/components/ui`.
- Every new stack route has a `SCREEN_TRANSITIONS` entry; forms use `useDiscardGuard`.
- Category labels: Food, Medication, Supplement, Supply. Unit picker labels: Pieces, Tablets, Capsules, Sachets, Grams (g), Millilitres (ml). Display: `1 piece`, `3 tablets`, `500 g`, `250 ml`.
- Warn before expiry defaults to 7.
- Generic error copy: "Something went wrong. Try again."
- Stale edit copy: "This supply changed since you opened it. Review it and save again."
- Don't change `apps/api`. Commits `<TICKET-ID>: <description>`, no Claude attribution.
- Run mobile tests with `pnpm --filter mobile exec vitest run <path>` from the repo root.

## Review Focus

1. A double tap on any submit (add, save, restock, use, dispose, adjust, reverse, archive) records once: the button is disabled while the promise is pending, and re-enabled on error.
2. A `CONFLICT` from use/dispose/adjust/reverse keeps the sheet open with the typed input and shows the message; the balances shown come from `details.current` or the re-read — pinned by `toScreenError` tests in Task 3.
3. Midnight passing with the supply page open re-reads and shows the batch as Expired — pinned by `nextOwnerDayChange` tests in Task 3; the hook wiring is the reviewer's to check.
4. A supply archived while its edit form is open: Save gets `NOT_FOUND` and the form leaves to the page — pinned by a round-trip test in Task 4.
5. An owner zone the device can't read (or `UTC` placeholder) never crashes the date tick: it falls back to foreground-only re-reads — pinned in Task 3.

---

### Task 1: `expiresSoon` on inventory items (IN-04-APP)

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (`InventoryItem`)
- Modify: `apps/mobile/src/data/inventory/inventory-repository.ts` (`SELECT_ITEM`, `toItems`, the `ItemRow` type)
- Create: `apps/mobile/src/data/inventory/inventory-expires-soon.test.ts`
- Modify: `apps/mobile/AGENTS.md` (inventory bullet)

**Interfaces:**
- Produces: `InventoryItem.expiresSoon: boolean` — true when some batch of the item with `remaining_milli > 0` satisfies `batchExpiresSoon(expiresOn, today, expiryLeadDays)` (from `@pawcare/core`); always false when `archivedAt !== null`. Present on `list`, `get`, and every write's returned item.

- [ ] **Step 1: Write the failing tests** (use `setupInventory`, `NOW` = 2026-12-11T02:00Z, owner zone Asia/Manila so today is `2026-12-11`)

```ts
describe('expiresSoon on items (IN-04-APP)', () => {
  it('is true when a batch with stock is within the lead', async () => {
    // create (lead 7), restock 5 expiring '2026-12-15' → get(id).expiresSoon === true and list().data[0].expiresSoon === true
  });
  it('is false when the only dated batch is outside the lead', async () => {
    // restock expiring '2026-12-30' with lead 7 → false; update expiryLeadDays 30 (version) → true
  });
  it('is false for an expired batch, an undated batch and an emptied batch', async () => {
    // restock '2026-12-01' confirmExpired → false; restock without expiresOn → false;
    // restock '2026-12-14' then dispose all of it → false
  });
  it('is carried on a write result', async () => {
    // (await inventory.restock({ itemId, quantity: 1, expiresOn: '2026-12-12' })).expiresSoon === true
  });
  it('is false once archived', async () => {
    // a supply whose batches are all emptied, archived → get(id).expiresSoon === false
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter mobile exec vitest run src/data/inventory/inventory-expires-soon.test.ts`
Expected: FAIL (`expiresSoon` is `undefined`).

- [ ] **Step 3: Implement.** Add `expiresSoon` to `InventoryItem` with a doc comment. In `SELECT_ITEM` add an `EXISTS` subquery (`remaining_milli > 0 AND expires_on IS NOT NULL AND expires_on >= today AND date(expires_on, '-' || i.expiry_lead_days || ' days') <= today`) as `expires_soon`, passing today for both placeholders (update every caller's parameter list), and map it in `toItems` as `row.archived_at === null && row.expires_soon === 1`. Add the field to the inventory bullet in `apps/mobile/AGENTS.md` ("`expiresSoon` on items: some batch with stock is expiring soon; false when archived; for the list's Expiring badge").

- [ ] **Step 4: Run the inventory tests**

Run: `pnpm --filter mobile exec vitest run src/data/inventory`
Expected: PASS (existing `toEqual` item assertions may need `expiresSoon: false` added; that is the only allowed change to existing tests).

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/data apps/mobile/AGENTS.md
git commit -m "IN-04-APP: Mark inventory items with stock expiring soon"
```

### Task 2: Emptied batches on `get` (IN-03-APP)

**Files:**
- Modify: `apps/mobile/src/data/types.ts` (new `InventoryGetOptions`)
- Modify: `apps/mobile/src/data/inventory/inventory-repository.ts` (`get`, `readItemDetail`)
- Modify: `apps/mobile/src/data/index.ts` (export the type)
- Create: `apps/mobile/src/data/inventory/inventory-empty-batches.test.ts`
- Modify: `apps/mobile/AGENTS.md`

**Interfaces:**
- Produces: `export interface InventoryGetOptions { includeEmptyBatches?: boolean }`; `get(id: string, options?: InventoryGetOptions): Promise<InventoryItemDetail>`. With the option, batches at 0 are included in the same order, `remainingQuantity: 0`, `expiresSoon: false`. Without it, unchanged. `readItemDetail(c, ownerId, id, today, { includeEmptyBatches })` gains the optional last parameter; other callers are unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
describe('get with includeEmptyBatches (IN-03-APP)', () => {
  it('returns a zero opening batch only when asked', async () => {
    // create with no initialQuantity → get(id).batches = []; get(id, { includeEmptyBatches: true }).batches
    //   → [{ remainingQuantity: 0, batchLabel: null, expiresOn: null, status: 'UNKNOWN_EXPIRY', expiresSoon: false }]
  });
  it('keeps batch order with emptied batches mixed in', async () => {
    // initialQuantity 2; restock 3 exp '2026-12-20'; restock 4 exp '2026-12-13'; use 4 from the '2026-12-13' batch
    // → ids in order: ['2026-12-13' (0, expiresSoon false), '2026-12-20' (3), opening (2)]
  });
  it('lets adjust raise an emptied batch read this way', async () => {
    // take the empty batch id from the option's result; adjust({ change: '+2', reason: 'Recount' }) → that batch 2
  });
  it('reads an archived supply\'s empty batches', async () => {
    // archive an emptied supply → get(id, { includeEmptyBatches: true }).batches.length > 0
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter mobile exec vitest run src/data/inventory/inventory-empty-batches.test.ts`
Expected: FAIL (empty batches not returned).

- [ ] **Step 3: Implement.** The batch query drops `AND remaining_milli > 0` when the option is set; `expiresSoon` is `remaining_milli > 0 && batchExpiresSoon(...)`. Document in the `get` JSDoc and the AGENTS.md inventory bullet ("`get(id, { includeEmptyBatches: true })` also returns batches at 0, for Adjust").

- [ ] **Step 4: Run the inventory tests**

Run: `pnpm --filter mobile exec vitest run src/data/inventory`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/data apps/mobile/AGENTS.md
git commit -m "IN-03-APP: Let get return emptied batches for corrections"
```

### Task 3: Display, status, activity, errors and date-tick helpers (IN-01-APP)

**Files:**
- Create: `apps/mobile/src/lib/supplies/labels.ts`, `status.ts`, `activity.ts`, `screen-error.ts`, `owner-day.ts`, `use-owner-day.ts`
- Test: `apps/mobile/src/lib/supplies/labels.test.ts`, `status.test.ts`, `activity.test.ts`, `screen-error.test.ts`, `owner-day.test.ts`

**Interfaces:**
- Consumes: Task 1 (`expiresSoon`), types from `@/data`.
- Produces:
  - `labels.ts`: `CATEGORY_OPTIONS: readonly { value: InventoryCategory; label: string }[]` (FOOD, MEDICATION, SUPPLEMENT, SUPPLY); `categoryLabel(c: InventoryCategory): string`; `categoryIllustration(c): IllustrationName` (food-bag, pill-bottle, vial, box); `UNIT_OPTIONS: readonly { value: InventoryUnit; label: string }[]`; `unitText(unit: InventoryUnit, quantity: number): string`; `quantityText(quantity: number, unit: InventoryUnit): string`; `signedQuantityText(quantity: number, unit: InventoryUnit): string` (`+3 tablets`, `−2 tablets` with U+2212, `0 g`); `isWholeUnit(unit): boolean`; `batchName(label: string | null): string` (`Batch A12` / `Unlabelled batch`).
  - `status.ts`: `type SupplyBadge = 'low-stock' | 'expired' | 'expiring'`; `itemBadge(item: InventoryItem): SupplyBadge | undefined`; `batchStatus(batch: StockBatch): 'usable' | 'expiring' | 'expired' | 'unknown-expiry'`; `batchExpiryText(batch: StockBatch): string`; `type SupplyBanner = { kind: 'no-stock' } | { kind: 'low-stock'; usable: number; threshold: number } | { kind: 'expired-batch'; batchId: string; label: string | null; expiresOn: string }`; `supplyBanners(item: InventoryItemDetail): SupplyBanner[]`; `firstLowSupply(items: InventoryItem[]): InventoryItem | undefined`.
  - `activity.ts`: `type ActivityRow = { id: string; type: LedgerType; detail: string; quantity: string; tappable: boolean; reversed: boolean }`; `activityRow(entry: StockActivityEntry, unit: InventoryUnit, zone: string): ActivityRow`.
  - `screen-error.ts`: `GENERIC_ERROR = 'Something went wrong. Try again.'`; `type ScreenError = { kind: 'fields'; fields: Record<string, string> } | { kind: 'conflict'; message: string; current: unknown } | { kind: 'not-found' } | { kind: 'other'; message: string }`; `toScreenError(error: unknown): ScreenError`; `type LiveView<T> = { state: 'loading' } | { state: 'not-found' } | { state: 'error' } | { state: 'ready'; data: T; refreshFailed: boolean }`; `liveView<T>(live: { data: T | undefined; error: DataError | undefined; loading: boolean }): LiveView<T>`.
  - `owner-day.ts`: `nextOwnerDayChange(zone: string, now: Date): number | null` (ms until the zone's next local midnight, `null` when the zone can't be read).
  - `use-owner-day.ts`: `useOwnerDay(): number` — a counter that increments at the owner's next local midnight (`nextOwnerDayChange` with `owner.get().timeZone`, read live on `['owners']`) and whenever `AppState` becomes `active`. No test (hook); keep it to wiring.

- [ ] **Step 1: Write the failing tests** — the key assertions:

```ts
// labels.test.ts
expect(quantityText(1, 'PIECE')).toBe('1 piece');
expect(quantityText(3, 'TABLET')).toBe('3 tablets');
expect(quantityText(2.5, 'GRAM')).toBe('2.5 g');
expect(quantityText(250, 'MILLILITER')).toBe('250 ml');
expect(signedQuantityText(-2, 'CAPSULE')).toBe('−2 capsules');
expect(signedQuantityText(1, 'SACHET')).toBe('+1 sachet');
expect(CATEGORY_OPTIONS.map((o) => o.label)).toEqual(['Food', 'Medication', 'Supplement', 'Supply']);
expect(UNIT_OPTIONS.map((o) => o.label)).toEqual(['Pieces', 'Tablets', 'Capsules', 'Sachets', 'Grams (g)', 'Millilitres (ml)']);
expect(isWholeUnit('GRAM')).toBe(false);
expect(batchName(null)).toBe('Unlabelled batch');

// status.test.ts (items built as plain objects of InventoryItem / InventoryItemDetail)
// itemBadge: lowStock → 'low-stock' even when also expired and expiring; physical > usable → 'expired';
//   expiresSoon → 'expiring'; archived → undefined; none → undefined
// batchStatus: EXPIRED → 'expired'; USABLE+expiresSoon → 'expiring'; UNKNOWN_EXPIRY → 'unknown-expiry'; USABLE → 'usable'
// batchExpiryText: 'Expired 3 Dec 2026' / 'Expires 20 Dec 2026' / 'No expiry date'
// supplyBanners: physical 0 → [{ kind: 'no-stock' }]; lowStock with stock → low-stock with usable and threshold;
//   one expired-batch banner per EXPIRED batch; archived → []
// firstLowSupply: the first lowStock item in list order

// activity.test.ts (zone 'Asia/Manila', recordedAt '2026-12-11T02:00:00.000Z' → '11 Dec, 10:00 AM' via formatWhen)
// OPENING → type 'opening', tappable false; RESTOCK → 'restocked', detail ends with batch names joined ', '
// DISPOSE with reason 'Spilled' → detail '11 Dec, 10:00 AM · Spilled'; quantity '−2 tablets'
// USE with reversedByTransactionId → tappable true, reversed true; REVERSE → 'reversed', tappable false

// screen-error.test.ts
// VALIDATION_FAILED { fields: { name: ['A', 'B'] } } → { kind: 'fields', fields: { name: 'A' } }
// CONFLICT { current: item } → { kind: 'conflict', message: <error.message>, current: item }
// NOT_FOUND → { kind: 'not-found' }; new Error('x') → { kind: 'other', message: GENERIC_ERROR }
// liveView: loading & no data → loading; data & loading → ready (refreshFailed false);
//   NOT_FOUND error → not-found; other error, no data → error; other error with data → ready, refreshFailed true

// owner-day.test.ts
expect(nextOwnerDayChange('Asia/Manila', new Date('2026-12-11T15:59:00Z'))).toBe(60_000);
expect(nextOwnerDayChange('UTC', new Date('2026-12-11T23:00:00Z'))).toBe(3_600_000);
expect(nextOwnerDayChange('Not/AZone', new Date('2026-12-11T00:00:00Z'))).toBeNull();
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter mobile exec vitest run src/lib/supplies`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement the modules** with the signatures above. `activityRow` uses `localDate`/`localClockTime` from `@pawcare/core` and `formatWhen` from `@/lib/format`; detail is `when · (reason ?? batch names)`, with just `when` when both are empty. `nextOwnerDayChange` uses `nextLocalMidnight` and catches a zone error. `useOwnerDay` lives in its own file so the pure tests don't import React Native.

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm --filter mobile exec vitest run src/lib/supplies`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/lib/supplies
git commit -m "IN-01-APP: Add supply labels, status, activity and error helpers"
```

### Task 4: Supply form helper with round trips (IN-01-APP)

**Files:**
- Create: `apps/mobile/src/lib/supplies/supply-form.ts`
- Test: `apps/mobile/src/lib/supplies/supply-form.test.ts`

**Interfaces:**
- Consumes: Task 3 `toScreenError`.
- Produces: `type SupplyFormState = { name: string; category: InventoryCategory | null; unit: InventoryUnit | null; petIds: string[]; lowStockThreshold: string; expiryLeadDays: 7 | 30 }` (keys match the data layer's field names, so field errors need no mapping); `EMPTY_SUPPLY_FORM` (`expiryLeadDays: 7`); `type Built<T> = { ok: true; input: T } | { ok: false; fields: Record<string, string> }`; `buildCreateInput(form): Built<CreateInventoryItemInput>`; `buildUpdateInput(form, item: { id: string; version: number }): Built<UpdateInventoryItemInput>`; `formFromItem(item: InventoryItem): SupplyFormState`. Missing category → `fields.category = 'Choose a category.'`; missing unit → `fields.unit = 'Choose how you count it.'` (both together when both missing). Name is trimmed; a blank threshold is left out on create and `null` on update; a typed threshold is sent as its text.

- [ ] **Step 1: Write the failing tests** (`openReadyTestData` from `../../data/testing/test-data`, as `notification-sync.test.ts` does)

```ts
it('refuses missing picks before calling the data layer', () => {
  expect(buildCreateInput({ ...EMPTY_SUPPLY_FORM, name: 'Kibble' })).toEqual({
    ok: false, fields: { category: 'Choose a category.', unit: 'Choose how you count it.' } });
});
it('creates, edits and clears the threshold through the repository', async () => {
  // build create { name: '  Kibble ', FOOD, GRAM, lowStockThreshold: '500', 30 } → inventory.create →
  //   item.name 'Kibble', lowStockThreshold 500, expiryLeadDays 30
  // formFromItem(item) → lowStockThreshold '500'; set '' → buildUpdateInput → update → lowStockThreshold null
});
it('shows the data layer field error under the threshold', async () => {
  // TABLET with lowStockThreshold '1.5' → create rejects → toScreenError → fields.lowStockThreshold is a string
});
it('gives a stale conflict with the current item', async () => {
  // update twice with the same version → second → toScreenError kind 'conflict', current.version === 2
});
it('gives not-found when the supply was archived while editing', async () => {
  // archive (zero stock) then update with the form → toScreenError → { kind: 'not-found' }
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter mobile exec vitest run src/lib/supplies/supply-form.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `supply-form.ts`.**

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm --filter mobile exec vitest run src/lib/supplies`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/lib/supplies
git commit -m "IN-01-APP: Build supply create and edit requests from the form"
```

### Task 5: Supplies list on the data layer (IN-01-APP)

**Files:**
- Modify: `apps/mobile/src/app/(tabs)/supplies.tsx`
- Create: `apps/mobile/src/lib/supplies/tables.ts` (`INVENTORY_TABLES`)

**Interfaces:**
- Consumes: Task 3 helpers, `useOwnerDay`, `liveView`; `data.inventory.list`, `data.pets.list`.
- Produces: `INVENTORY_TABLES: readonly TableName[]` (the Global Constraints list), used by Tasks 6–8.

- [ ] **Step 1: Rewrite the screen.** One `useLiveQuery(INVENTORY_TABLES, read, [petFilter, day, attempt])` whose `read` loops `inventory.list({ petId, limit: 100, cursor })` until `nextCursor` is `null`, and reads `pets.list({ limit: 100 })` for the chips. `liveView` picks the state: loading → three `Skeleton` rows; error → `Banner` (tone danger, "Couldn't load your supplies", action "Try again" bumps `attempt`); ready → the demo layout. Chips only when an active pet exists; reset `petFilter` if its pet disappears. Row subtitle `${categoryLabel} · ${pet names or 'Household'}`; quantity `quantityText(usableQuantity, unit)`; `alert={itemBadge(item)}`; illustration `categoryIllustration`. Low banner from `firstLowSupply` when unfiltered, copy as now with `quantityText`. Empty unfiltered: the demo's EmptyState; empty under a filter: EmptyState title `No supplies for ${pet} yet.` with Add an item. Keep the search placeholder toast.
- [ ] **Step 2: Typecheck and lint**

Run: `pnpm --filter mobile typecheck && pnpm --filter mobile lint`
Expected: exit 0.

- [ ] **Step 3: Commit**

```bash
git add "apps/mobile/src/app/(tabs)/supplies.tsx" apps/mobile/src/lib/supplies/tables.ts
git commit -m "IN-01-APP: Show supplies from the phone database"
```

### Task 6: Add and edit form, route move (IN-01-APP, IN-04-APP)

**Files:**
- Create: `apps/mobile/src/components/supply-form.tsx`
- Modify: `apps/mobile/src/app/supplies/new.tsx`
- Move: `apps/mobile/src/app/supplies/[id].tsx` → `apps/mobile/src/app/supplies/[id]/index.tsx` (`git mv`, content unchanged in this task)
- Create: `apps/mobile/src/app/supplies/[id]/edit.tsx`
- Modify: `apps/mobile/src/lib/motion.ts`, `apps/mobile/src/lib/motion.test.ts`

**Interfaces:**
- Consumes: Task 4 (`SupplyFormState`, builders, `formFromItem`), Task 3 (`toScreenError`, labels), Task 5 `INVENTORY_TABLES`.
- Produces: `SupplyForm({ mode: 'add' | 'edit', initial: SupplyFormState, pets: { id: string; name: string; archived: boolean }[], unitLocked: boolean, errors: Record<string, string>, banner?: string, saving: boolean, onSave(form: SupplyFormState): void })`; routes `supplies/[id]/index` (page) and `supplies/[id]/edit` (task).

- [ ] **Step 1: Write the failing motion test change**: in `motion.test.ts` replace `'supplies/[id]'` in `replacedByForms` with `'supplies/[id]/index'`, and add `'supplies/[id]/edit'` wherever the file lists task routes.

Run: `pnpm --filter mobile exec vitest run src/lib/motion.test.ts`
Expected: FAIL (no transition for the new route names).

- [ ] **Step 2: Implement.** `git mv` the detail route; update `SCREEN_TRANSITIONS` (`'supplies/[id]/index': 'page'`, `'supplies/[id]/edit': 'task'`, remove `'supplies/[id]'`). `SupplyForm` renders the demo form's layout with `CATEGORY_OPTIONS`, `UNIT_OPTIONS` (picker hidden and the field read-only with helper "Locked after the first stock change." when `unitLocked`), Used by (hidden when `pets` is empty; archived pets only when already selected), Low-stock alert at (`keyboardType` `number-pad` for whole units, else `decimal-pad`), Warn before expiry 7/30, the caption "New items start at 0. Add stock with Restock after saving." on add only, and `banner` as a warning `Banner` at the top. `new.tsx`: `EMPTY_SUPPLY_FORM`, active pets from `pets.list`, `buildCreateInput` → `inventory.create` → toast "Item added" → `guard.leave(() => router.replace('/supplies/' + id))`. `edit.tsx`: live `get(id)` + pets (active plus linked), `formFromItem` once on first load, `buildUpdateInput` with the latest known version → `update` → toast "Changes saved" → `guard.leave(() => router.back())`; `conflict` → banner (Global Constraints copy), keep the input, take `version` from `current`; `not-found` → `router.back()`. Both set `saving` around the call and map `fields` errors.

- [ ] **Step 3: Run motion test, typecheck and lint**

Run: `pnpm --filter mobile exec vitest run src/lib/motion.test.ts && pnpm --filter mobile typecheck && pnpm --filter mobile lint`
Expected: PASS, exit 0.

- [ ] **Step 4: Commit**

```bash
git add apps/mobile/src/app/supplies apps/mobile/src/components/supply-form.tsx apps/mobile/src/lib/motion.ts apps/mobile/src/lib/motion.test.ts
git commit -m "IN-04-APP: Add and edit supplies with alert settings on the phone database"
```

### Task 7: Supply page, restock and archive (IN-02-APP, IN-04-APP)

**Files:**
- Modify: `apps/mobile/src/app/supplies/[id]/index.tsx`
- Create: `apps/mobile/src/components/supply-sheets.tsx` (sheets move here from the page; this task adds `RestockSheet`, `ArchiveSheet`, `SupplyMenuSheet`)

**Interfaces:**
- Consumes: Tasks 3, 5 (`INVENTORY_TABLES`), `useOwnerDay`, `owner.get()` for today's date (`localDate(zone, new Date())`).
- Produces: `RestockSheet({ visible, item: InventoryItemDetail, today: string, onClose })`, `ArchiveSheet({ visible, item: InventoryItem, onClose })`, `SupplyMenuSheet({ visible, onEdit, onArchive, onClose })`, and the page's `sheet` state used by Task 8.

- [ ] **Step 1: Implement the page.** Live read of `get(id)`, `activity({ itemId, limit: 20 })` pages 1…n (`shown` count in state, "Show more" when a next cursor exists) and the owner zone, deps `[id, day, attempt, shown]`. `liveView` → loading skeleton, `NotFound title="Supply"`, error Banner with Try again, ready. Header More actions → `SupplyMenuSheet` (Edit item → `router.push('/supplies/' + id + '/edit')`; Archive item); none when archived. Hero: `TypeTag` with `categoryLabel`, archived `StatusBadge`, body `Used by {pet names or 'the household'} · counted in {unitText(unit, 2)}`. Stat pills Physical / Usable / Alert at (`quantityText` or 'Not set'). Banners from `supplyBanners` with the demo copy (`batchName` for labels); low-stock and no-stock actions open Restock, expired-batch opens Dispose (Task 8). Buttons Restock, Use (disabled when `usableQuantity <= 0`), Dispose (disabled when no batch has stock), Adjust (always enabled while active). Batches via `BatchRow` with `batchName`, `batchExpiryText`, `quantityText(remainingQuantity)`, `batchStatus`. Activity via `LedgerRow` from `activityRow`; a reversed tappable row toasts "This entry was already reversed."; other tappable rows open Reverse (Task 8). Archived: Banner "Archived on {formatDate(localDate(zone, archivedAt))}", body as now, no actions. `?sheet=restock` opens Restock once.
- [ ] **Step 2: Implement `RestockSheet`.** Quantity (text), Batch (optional), Expires on (`DateSheet` with `today` passed as its reference date — add an optional `today?: string` prop to `DateSheet` that overrides the store's `today`, used only here). Submit disabled while empty or saving; `restock({ itemId, quantity, batchLabel, expiresOn })`; a field error on `expiresOn` shows the "This batch is already expired" warning and turns the button into "Add expired stock", which resends with `confirmExpired: true`; other field errors under their fields; success toast `{quantityText} added`, close.
- [ ] **Step 3: Implement `ArchiveSheet`.** `physicalQuantity > 0` → the demo's "Can't archive yet" sheet; else the confirm sheet → `archive({ id, version })`; a `fields.id` or `conflict` error shows in the sheet; success closes (the page re-reads to its archived state).
- [ ] **Step 4: Typecheck and lint**

Run: `pnpm --filter mobile typecheck && pnpm --filter mobile lint`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/app/supplies apps/mobile/src/components/supply-sheets.tsx apps/mobile/src/components/sheets.tsx
git commit -m "IN-02-APP: Show a supply and restock it from the phone database"
```

### Task 8: Use, dispose, adjust and reverse sheets (IN-03-APP)

**Files:**
- Modify: `apps/mobile/src/components/supply-sheets.tsx` (add `UseSheet`, `DisposeAdjustSheet`, `ReverseSheet`)
- Modify: `apps/mobile/src/app/supplies/[id]/index.tsx` (wire them)

**Interfaces:**
- Consumes: Task 2 (`includeEmptyBatches`), Task 3, Task 7's page.
- Produces: `UseSheet({ visible, item: InventoryItemDetail, onClose })`, `DisposeAdjustSheet({ visible, item: InventoryItemDetail, mode: 'dispose' | 'adjust', onClose })`, `ReverseSheet({ visible, item: InventoryItem, entry: StockActivityEntry | null, onClose, onAdjustInstead })`.

- [ ] **Step 1: `UseSheet`.** Quantity; From batch: "Earliest expiry first" (default, no `batchId`) or one `USABLE`/`UNKNOWN_EXPIRY` batch with stock; For: the item's pets with `archived: false` (hidden when none; optional); Prescription (optional): `item.prescriptions` by medication name with pet name (hidden when none; sent without `petId`). `use(...)`; `conflict` → Banner in the sheet with the message, input kept; field errors under fields; success toast `{quantityText} recorded as used`.
- [ ] **Step 2: `DisposeAdjustSheet`.** Segmented Dispose / Adjust. Dispose lists batches with stock (expired included); Adjust reads `get(item.id, { includeEmptyBatches: true })` live while open and lists all, emptied ones with "0 left". Quantity (dispose) or Change ± (adjust, sent as typed, e.g. `-2`, `+1.5`); Reason required (1–500, `maxLength={500}`). Errors as Use. Success toasts as the demo's.
- [ ] **Step 3: `ReverseSheet`.** Shows the entry's `activityRow`; Reverse → `reverse({ itemId, transactionId })`; a `conflict` whose message is `REVERSAL_BLOCKED_MESSAGE` shows it with an "Adjust instead" button calling `onAdjustInstead` (the page opens Adjust); other errors in the sheet.
- [ ] **Step 4: Typecheck and lint**

Run: `pnpm --filter mobile typecheck && pnpm --filter mobile lint`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/src/components/supply-sheets.tsx apps/mobile/src/app/supplies
git commit -m "IN-03-APP: Record use, disposal, corrections and reversals on the phone database"
```

### Task 9: Hide the dose stock step and remove the demo supply actions (IN-03-APP)

**Files:**
- Modify: `apps/mobile/src/components/sheets.tsx` (`DoseSheet`)
- Modify: `apps/mobile/src/lib/store.tsx`, `apps/mobile/src/lib/derive.ts`, `apps/mobile/src/lib/derive.test.ts`

- [ ] **Step 1: Remove the step.** In `DoseSheet`, delete the "Record stock use too?" block and everything it alone used (`supply` lookup, `supplyStats`, `consumptionOrder`, `actions.consume`). Logging Taken/Skipped is unchanged.
- [ ] **Step 2: Remove dead demo code.** Delete store actions `addSupply`, `restock`, `consume`, `dispose`, `adjust`, `reverse`, `archiveSupply` and helpers only they used; delete `supplyStats`, `SupplyStats`, `batchState`, `BatchState`, `consumptionOrder` from `derive.ts` and the `supply balances (IN-02, IN-04)` describe block from `derive.test.ts`. Keep `state.supplies`, its seed, `Supply`/`Batch` types, `round` and `parseQuantity` if still used. Confirm with `grep -rn "supplyStats\|consumptionOrder\|batchState\|actions.consume\|addSupply\|archiveSupply" apps/mobile/src` → no matches.
- [ ] **Step 3: Run tests, typecheck and lint**

Run: `pnpm --filter mobile test && pnpm --filter mobile typecheck && pnpm --filter mobile lint`
Expected: PASS, exit 0.

- [ ] **Step 4: Commit**

```bash
git add apps/mobile/src
git commit -m "IN-03-APP: Hide the dose stock step until prescriptions move to the phone database"
```

### Task 10: Docs, backlog and full checks (IN-04-APP)

**Files:**
- Modify: `apps/mobile/AGENTS.md`, `docs/backlog.csv`, `docs/decisions.md`

- [ ] **Step 1: AGENTS.md** — a "Screens on the data layer" bullet in the data-layer section: live reads with `useLiveQuery` plus `useOwnerDay()` and an `attempt` counter in deps; `liveView` for loading / not found / error / ready; `toScreenError` for writes; submit disabled until the call settles; Supplies (`src/lib/supplies`) is the first example. Note the dose sheet's stock step is hidden until VC-02-APP / IN-03-RX-APP.
- [ ] **Step 2: backlog.csv** — `IN-04` and `RM-02-IN` to `Done`; `IN-01-APP`, `IN-02-APP`, `IN-03-APP`, `IN-04-APP` to `In Review` with the spec column pointing at this design.
- [ ] **Step 3: decisions.md** — a 14 Dec 2026 entry: the four tasks together; pets from the phone database (hidden until PF-02-APP); owner zone UTC until PF-01-APP; the dose step hidden; `includeEmptyBatches` and `expiresSoon`; edit reuses the form; lead default 7; IN-04 and RM-02-IN Done (merged).
- [ ] **Step 4: Full checks**

Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`
Expected: exit 0. (`pnpm test:e2e` needs Docker and `DATABASE_URL`, not available here; CI runs it. `apps/api` is untouched.)

- [ ] **Step 5: Commit**

```bash
git add apps/mobile/AGENTS.md docs/backlog.csv docs/decisions.md
git commit -m "IN-04-APP: Document the Supplies screens and mark IN-04 and RM-02-IN Done"
```

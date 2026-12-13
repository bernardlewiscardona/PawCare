# IN-03-RX — Link a prescription to a household supply: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `prescriptions.create`/`update` set or clear `inventoryItemId`, and `Prescription` returns it. The inventory item detail lists the prescriptions linked to it, so IN-03's `use({ prescriptionId })` works through the contract.

**Architecture:** No migration. `prescriptions.inventory_item_id` (0007) and 0015's same-owner triggers already exist. The prescription repository gets a scoped item check (`NOT_FOUND` for unknown, another owner's or archived items, except the link already held). The inventory `readItemDetail` adds one query for linked prescriptions.

**Tech Stack:** TypeScript, the Expo phone data layer (`apps/mobile/src/data`), SQLite (node SQLite in tests), Vitest `*.test.ts`.

**Spec:** `docs/superpowers/specs/2026-12-14-in-03-rx-link-prescription-design.md` (VC-02 design notes; IN-03 design).

## Global Constraints

- The link implies no dose, unit or stock effect. Linking never adds pet links to the item, never deducts stock, and never creates reminders.
- There is no pet rule. The item's IN-01 pet links don't matter, and any category can be linked.
- An unknown, malformed (not a UUID), another owner's or archived item is `NOT_FOUND` (`notFound()` from `../errors`), and leaks nothing.
- Error order:
  - On create: shape → pet `NOT_FOUND` → item `NOT_FOUND` → field errors → before-birth confirmation.
  - On update: shape → record/item `NOT_FOUND` → voided/stale `CONFLICT` → field errors.
- Resending the item that is already linked is no change, even if that item has been archived since.
- A link change bumps the care record's `version` but not `schedule_version`. The change-log field name is `inventoryItemId`.
- `InventoryItemDetail.prescriptions: LinkedPrescription[]`:
  - Each entry is `{ id, petId, petName, medicationName }`.
  - It includes linked prescriptions with care record `status = 'ACTIVE'` whose pet is not archived. Stopped and ended ones are included.
  - Order: `medication_name COLLATE NOCASE`, then `record_id`.
- Commits: `IN-03-RX: <imperative>`, no trailers. After editing `packages/core`, run `pnpm --filter @pawcare/core build` (this plan shouldn't need to).
- Full check before In Review: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`, plus e2e via `docker compose exec -T api pnpm test:e2e`.

## Review Focus

1. **The archived-item keep rule:** an update that resends the current (now archived) item, or changes only other fields, must succeed. Test: Task 2 "keeps a link to an item archived since".
2. **Item check before the stale-version check:** a stale `version` plus another owner's item must answer `NOT_FOUND`, not `CONFLICT`. Test: Task 2 "an unusable item is NOT_FOUND before a stale version".
3. **`schedule_version` unchanged on a link-only edit.** Doses must not be rebuilt. Test: Task 2 "links without touching the schedule".
4. **The detail list matches what `use` accepts:** voided prescriptions and archived pets are left out, stopped ones are kept. Test: Task 3 "lists only prescriptions use accepts".
5. **End to end:** linking through the contract makes `use({ prescriptionId })` succeed without `petId`, even when the item isn't linked to that pet. Test: Task 3 "a use records a prescription linked through the contract".

---

### Task 1: Link on create and return it on read

**Files:**
- Modify: `apps/mobile/src/data/types.ts`
  - `Prescription` gains `inventoryItemId: string | null` (doc: "The household supply this is given from (IN-03-RX), or `null`; implies no dose or unit.").
  - `CreatePrescriptionInput` gains `inventoryItemId?: string`.
- Modify: `apps/mobile/src/data/prescriptions/prescription-input.ts`. Add `'inventoryItemId'` to `ALLOWED`. On create, a non-string is `INVALID`.
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`:
  - add `p.inventory_item_id` to `SELECT_PRESCRIPTION` and `PrescriptionRow`;
  - map it in `toPrescriptions`;
  - add the item check and the INSERT column in `create`;
  - add the change-log field.
- Test: `apps/mobile/src/data/prescriptions/prescription-supply-link.test.ts` (new).

**Interfaces:**
- Produces:
  - `async function checkLinkableItem(c: SqlConnection, ownerId: string, itemId: string, keep: string | null): Promise<void>`, in `prescription-repository.ts`. It throws `notFound()` unless `itemId === keep`, or `itemId` is a UUID naming one of the owner's items with `archived_at IS NULL`.
  - `Prescription.inventoryItemId`.
- Consumes: `setupInventory`, `addOtherOwnerItem`, `rejection`, `fieldsOf` from `../inventory/inventory-test-setup`.

- [ ] **Step 1: Write the failing tests** in `prescription-supply-link.test.ts`, `describe('prescriptions.create: supply link (IN-03-RX)')`. Use `setupInventory()`, an item `Pills` (`MEDICATION`, `TABLET`, no pets), and a base input for `rex`: `scheduleMode: 'AS_NEEDED'`, `startsOn: '2026-12-01'`.
  - `links a supply and returns it`:
    - `create({...base, inventoryItemId: item.id})` gives `inventoryItemId: item.id`;
    - `get` and `listForPet` return the same value;
    - the `prescription.created` change-log `fields` contains `inventoryItemId` after `scheduleMode`;
    - `inventory.get(item.id).pets` is still `[]`, which shows no pet link is added.
  - `without a supply the link is null`: `inventoryItemId` is `null`, and the change log doesn't list it.
  - `links any category to any pet`: a `FOOD` item linked only to `mochi` links to Rex's prescription.
  - `an unknown, malformed, other owner's or archived item is NOT_FOUND and writes nothing`:
    - test each of a random UUID, `'nope'`, `addOtherOwnerItem(db).itemId`, and an item archived by raw SQL;
    - each gives `code: 'NOT_FOUND'`;
    - the prescription row count is unchanged.
  - `a non-string item is INVALID`: `inventoryItemId: 7` gives `VALIDATION_FAILED` with `fieldsOf(e).inventoryItemId` equal to `[INVALID]`.
  - `an unknown pet is NOT_FOUND before the item`: an archived pet plus a bad item gives `NOT_FOUND`. Also: a bad item with a blank `medicationName` gives `NOT_FOUND`, not `VALIDATION_FAILED`.

- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/prescriptions/prescription-supply-link.test.ts`.
  Expected: FAIL. `inventoryItemId` is undefined, and the shape check refuses the key as `NOT_ALLOWED`.

- [ ] **Step 3: Implement.**
  - Add the types, the parser change, the row mapping and `checkLinkableItem`. Call `checkLinkableItem(c, ownerId, dto.inventoryItemId, null)` right after the pet check in `create`, only when the field is sent.
  - Insert `inventory_item_id`.
  - Change-log fields: `..., 'scheduleMode', ...(dailyTimes), ...(linked ? ['inventoryItemId'] : [])`.
  - Fix any existing test that compares a whole `Prescription` literal, by adding `inventoryItemId: null`.

- [ ] **Step 4: Run** the new file, then `pnpm --filter mobile exec vitest run src/data/prescriptions src/data/timeline`.
  Expected: PASS.

- [ ] **Step 5: Commit**: `IN-03-RX: Link a supply when recording a prescription`.

### Task 2: Set, change or clear the link on update

**Files:**
- Modify: `apps/mobile/src/data/types.ts`. `UpdatePrescriptionInput` gains `inventoryItemId?: string | null` (doc: "`null` clears the link; an item already linked stays linkable after it is archived.").
- Modify: `prescription-input.ts`. In `parseUpdatePrescriptionInput`, `inventoryItemId` must be a string or `null`, otherwise it is `INVALID`.
- Modify: `prescription-repository.ts`:
  - `PrescriptionFields` gains `inventoryItemId: string | null`;
  - in `mergePrescriptionUpdate`, `undefined` keeps the current value, and `null` or a string replaces it; push `'inventoryItemId'` into `fields` after `dailyTimes` when it changed, and leave it out of `SCHEDULE_FIELDS`;
  - the UPDATE writes `inventory_item_id = ?`;
  - `normalizePrescription` sets `inventoryItemId: dto.inventoryItemId ?? null`.
- Modify: `prescription-repository.ts` `update`. When `typeof dto.inventoryItemId === 'string'`, run the item check **before** `readForChange`:
  - read the current link with `SELECT inventory_item_id FROM prescriptions WHERE owner_id = ? AND record_id = ?` (an unknown or malformed record gives `keep = null`, and `readForChange` then answers `NOT_FOUND` anyway);
  - then call `checkLinkableItem(c, ownerId, dto.inventoryItemId, keep)`.
- Modify: `apps/mobile/src/data/prescriptions/prescription-repository.ts`. Add to the doc comments of `create` and `update`: the link and its `NOT_FOUND`.
- Test: `prescription-supply-link.test.ts`, `describe('prescriptions.update: supply link (IN-03-RX)')`.

**Interfaces:**
- Consumes: `checkLinkableItem` from Task 1.
- Produces: `UpdatePrescriptionInput.inventoryItemId`.

- [ ] **Step 1: Write the failing tests.** Use a `FIXED_DAILY` prescription with `dailyTimes: ['08:00']`, so that `schedule_version` means something. Read it with `SELECT schedule_version FROM prescriptions`.
  - `links without touching the schedule`:
    - `update({ id, version: 1, inventoryItemId: item.id })` gives `inventoryItemId: item.id` and `version: 2`;
    - `schedule_version` stays `1`;
    - the change log `prescription.updated` has `fields` `'["inventoryItemId"]'`.
  - `changes to another item and clears with null`: each call bumps `version`, and `null` gives `inventoryItemId: null`.
  - `resending the same item changes nothing`: the update returns `version` 1, and the change log gains no row.
  - `keeps a link to an item archived since`:
    - link the item, then archive it by raw SQL;
    - `update({ id, version: 2, medicationName: 'Apoquel 5.4 mg' })` succeeds and keeps `inventoryItemId`;
    - `update({ id, version: 3, inventoryItemId: item.id })` also succeeds and changes nothing.
  - `an archived, other owner's or unknown new item is NOT_FOUND`: the prescription is unchanged.
  - `an unusable item is NOT_FOUND before a stale version`: `version: 9` with another owner's item gives `NOT_FOUND`.
  - `a voided prescription can't be relinked`: void it by raw SQL (`voidRecord` from `../inventory/inventory-test-setup`); `update({ inventoryItemId: null })` gives `CONFLICT`.
  - `stop and void keep the link`: link, `stop`, then `get` keeps `inventoryItemId`. Do the same with `void({ reason: 'Entered twice' })`.
  - `a non-string, non-null item is INVALID`: `inventoryItemId: 7` gives `[INVALID]` on `inventoryItemId`.

- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/prescriptions/prescription-supply-link.test.ts`.
  Expected: the update tests FAIL; the create tests PASS.

- [ ] **Step 3: Implement** as listed under Files.

- [ ] **Step 4: Run** `pnpm --filter mobile exec vitest run src/data/prescriptions src/data/timeline src/data/doses`.
  Expected: PASS.

- [ ] **Step 5: Commit**: `IN-03-RX: Change or clear a prescription's supply link`.

### Task 3: List linked prescriptions on the item, and close out

**Files:**
- Modify: `apps/mobile/src/data/types.ts`:
  - add `export interface LinkedPrescription { id: string; petId: string; petName: string; medicationName: string }` (doc: "A prescription linked to this supply that `use` accepts (IN-03-RX).");
  - `InventoryItemDetail` gains `prescriptions: LinkedPrescription[]` (doc: "not voided, pet not archived; by medication name, then ID").
- Modify: `apps/mobile/src/data/index.ts`: export `LinkedPrescription`.
- Modify: `apps/mobile/src/data/inventory/inventory-repository.ts`. `readItemDetail` adds the query, and the `get` doc mentions `prescriptions`.
- Modify: inventory tests that compare a whole detail literal: add `prescriptions: []`.
- Modify: `apps/mobile/src/data/inventory/inventory-test-setup.ts`. Remove `linkPrescription`, and move its callers in `inventory-use.test.ts` to `prescriptions.update({ id, version: 1, inventoryItemId })`. If a caller's prescription is voided or its pet is archived before linking, link first, then void or archive.
- Modify: `apps/mobile/AGENTS.md`:
  - prescriptions line 59/61: `inventoryItemId` on create and update (the rules, `null` clears);
  - inventory line 79:
    - drop "(none can be linked until `IN-03-RX`)";
    - add `get`'s `prescriptions`;
    - add `'care_records', 'prescriptions'` to the watch list;
    - add "send `prescriptionId` without `petId`";
    - name `IN-03-RX-APP`.
- Modify: `docs/backlog.csv`: `IN-03-RX` → `In Review`.
- Modify: `docs/design/erd-and-flows.md`: add an IN-03-RX note to the "Household inventory on the phone" row (link set through `prescriptions.create`/`update`; no migration).
- Test: `apps/mobile/src/data/inventory/inventory-prescriptions.test.ts` (new).

**Interfaces:**
- Consumes: `CreatePrescriptionInput.inventoryItemId` and `UpdatePrescriptionInput.inventoryItemId` (Tasks 1–2).
- Produces: `InventoryItemDetail.prescriptions`.

- [ ] **Step 1: Write the failing tests** in `inventory-prescriptions.test.ts`.
  - `lists only prescriptions use accepts`. Link to one item:
    - `Zyrtec` for Rex;
    - `apoquel` for Mochi, which is then stopped (`prescriptions.stop`);
    - a voided one;
    - one whose pet is archived (archive it with `archivePet` after linking).
    - Also link `Other` to a different item.
    - `inventory.get(item.id).prescriptions` equals `[{ id: apoquel.id, petId: mochi.id, petName: 'Mochi', medicationName: 'apoquel' }, { id: zyrtec.id, petId: rex.id, petName: 'Rex', medicationName: 'Zyrtec' }]`. The order is case-insensitive.
  - `an item with no links lists none`: `prescriptions` equals `[]`.
  - `writes return the list too`: `restock` on a linked item returns `prescriptions` with length 1.
  - `a use records a prescription linked through the contract`:
    - the item is linked only to `mochi` and has 10 tablets;
    - create Rex's prescription with `inventoryItemId: item.id`;
    - `use({ itemId, quantity: '1', prescriptionId })` succeeds;
    - the `activity` top entry has `prescriptionId` equal to the prescription's ID.

- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/inventory/inventory-prescriptions.test.ts`.
  Expected: FAIL, because `prescriptions` is undefined. The use test may already pass; if it does, keep it as the end-to-end pin and note that in the ledger.

- [ ] **Step 3: Implement** the query in `readItemDetail`:
  ```sql
  SELECT p.record_id AS id, p.pet_id, pet.name AS pet_name, p.medication_name
  FROM prescriptions p
  JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
  JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
  WHERE p.owner_id = ? AND p.inventory_item_id = ? AND r.status = 'ACTIVE'
    AND pet.archived_at IS NULL
  ORDER BY p.medication_name COLLATE NOCASE, p.record_id
  ```
  Then make the test-setup, AGENTS.md, backlog and ERD-note changes listed above.

- [ ] **Step 4: Run** the full check from Global Constraints.
  Expected: everything passes. e2e may hit the known flaky `pets.e2e-spec.ts` same-millisecond test; re-run it once in isolation if so.

- [ ] **Step 5: Commit**: `IN-03-RX: List a supply's linked prescriptions and describe the link for the app`.

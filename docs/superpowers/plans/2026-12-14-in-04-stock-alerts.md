# IN-04 Low-stock and Expiry Alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each household supply a low-stock threshold, an expiry lead, an archive action and stored alert episodes that open and resolve on every inventory write and in the reminder pass.

**Architecture:** Migration 0017 adds `inventory_alerts`, mirroring the server. One function, `refreshInventoryAlerts` in a new `inventory/alerts.ts`, opens and resolves episodes; every inventory write calls it for its supply, and `reconcile` calls it for all supplies. The supply's `lowStock`, `archivedAt` and each batch's `expiresSoon` are derived on read.

**Tech Stack:** TypeScript, SQLite (node SQLite in tests), Vitest, `@pawcare/core`.

**Spec:** `docs/superpowers/specs/2026-12-14-in-04-stock-alerts-design.md` (approved 14 Dec 2026).

## Global Constraints

- Run mobile tests from the repo root: `pnpm --filter mobile exec vitest run <path>`. After editing `packages/core`, run `pnpm --filter @pawcare/core build` before mobile tests see it.
- Commits: `IN-04: <imperative>`, the repo's git identity, no Claude trailers.
- Test owner: `openReadyTestData` sets `Asia/Manila`; `NOW` in `inventory-test-setup.ts` is `2026-12-11T02:00:00Z`, so the owner's today is `2026-12-11`.
- Copy, verbatim: `ARCHIVE_NOT_EMPTY_MESSAGE` = "This supply still has stock. Use, dispose of or adjust it to 0 before archiving."; `EXPIRY_LEAD_MESSAGE` = "Choose 7 or 30 days."
- Threshold rule: IN-01's `toMilli(value, unit)` (0 or more, at most 3 decimals, whole for discrete units, up to 999,999,999.999) and its messages, on `lowStockThreshold`.
- Error order everywhere: shape `VALIDATION_FAILED` → `NOT_FOUND` (details null) → stale version `CONFLICT` with `details.current` → field errors.
- Alerts write no `change_log` rows. Nothing in IN-04 touches reminders tables, the inbox or `WATCHED_TABLES` (RM-02-IN).

## Review Focus

1. A failed write (not enough stock, a field error) must leave no alert rows: the refresh runs inside the write and rolls back with it. Test in Task 3.
2. The reminder pass refreshes every supply of this owner and never another owner's. Test in Task 5.
3. A batch dated today is expiring, not expired; it becomes expired the next owner-local day. Test in Task 3.
4. Changing the lead after an expiring alert opened keeps it open, while `expiresSoon` follows the new lead. Test in Task 3.
5. A use that brings usable stock to exactly the threshold opens an episode; resending the same threshold on update writes nothing. Tests in Tasks 2 and 3.

---

### Task 1: Migration 0017 `inventory_alerts`

**Files:**
- Create: `apps/mobile/src/data/migrations/0017-inventory-alerts.ts`, `apps/mobile/src/data/migrations/schema-0017.test.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts` (register), `apps/mobile/src/data/database.ts` (`TableName` gains `'inventory_alerts'`), `apps/mobile/src/data/migrations/0015-inventory.ts` (comment only: the FN-02 note deletes `inventory_alerts` first; the "inventory_alerts is IN-04's" and "unused until IN-04" notes point to 0017)

**Interfaces:**
- Produces: table `inventory_alerts (id, owner_id, item_id, batch_id, type, episode_number, opened_at, resolved_at, created_at, updated_at)`; `TableName` `'inventory_alerts'`.

- [ ] **Step 1: Write `schema-0017.test.ts`.** Follow `schema-0016.test.ts`. Tests:
  - `migrates an existing database from 16 to 17` → `{ from: 16, to: 17 }` and the table exists.
  - `refuses a low-stock alert with a batch, and a batch alert without one` (CHECK `(type = 'LOW_STOCK') = (batch_id IS NULL)`).
  - `allows one open low-stock episode per supply` (second open row for the same item fails; a second with `resolved_at` set on the first succeeds with `episode_number` 2; a repeated `(item_id, episode_number)` fails).
  - `allows one alert of each type per batch` (`UNIQUE (batch_id, type)`).
  - `refuses an alert on another owner's supply or batch` (same-owner FKs, `PRAGMA foreign_keys` on as in other schema tests).
  - `refuses an episode number below 1, an unknown type and a malformed time`.
- [ ] **Step 2: Run it.** `pnpm --filter mobile exec vitest run src/data/migrations/schema-0017.test.ts` → FAIL (`{ from: 16, to: 16 }`).
- [ ] **Step 3: Write migration 0017** (`version: 17`, `name: 'inventory-alerts'`), with CLAUDE.md's SQLite conversions:
  - `id TEXT PRIMARY KEY CHECK (length(id) = 36)`, `owner_id TEXT NOT NULL REFERENCES owners (id)`, `item_id TEXT NOT NULL`, `batch_id TEXT`, `type TEXT NOT NULL CHECK (type IN ('LOW_STOCK','EXPIRING','EXPIRED'))`, `episode_number INTEGER NOT NULL CHECK (episode_number >= 1)`, `opened_at`, `resolved_at` (nullable), `created_at`, `updated_at` with 0015's `strftime(...) IS x` checks.
  - `UNIQUE (owner_id, id)`; `CHECK ((type = 'LOW_STOCK') = (batch_id IS NULL))`; `FOREIGN KEY (owner_id, item_id) REFERENCES inventory_items (owner_id, id)`; `FOREIGN KEY (owner_id, item_id, batch_id) REFERENCES stock_batches (owner_id, item_id, id)` (0015's `UNIQUE (owner_id, item_id, id)`).
  - The server's index names: `inventory_alerts_batch_id_type_key` on `(batch_id, type)`; `inventory_alerts_one_open_low_stock_key` on `(item_id) WHERE type = 'LOW_STOCK' AND resolved_at IS NULL`; `inventory_alerts_low_stock_episode_key` on `(item_id, episode_number) WHERE type = 'LOW_STOCK'`.
  - Header comment: mirrors the baseline; no change_log rows; no FK from `reminder_schedules.inventory_alert_id` (RM-02-IN checks it); FN-02 deletes alerts before batches and items.
- [ ] **Step 4: Run** schema-0017 plus `src/data/migrations src/data/open.test.ts` → PASS.
- [ ] **Step 5: Commit** `IN-04: Add the inventory alerts table`.

### Task 2: Threshold, expiry lead and status on read

**Files:**
- Modify: `packages/core/src/inventory-rules.ts`, `packages/core/src/inventory-rules.spec.ts`, `packages/core/src/index.ts`
- Modify: `apps/mobile/src/data/types.ts`, `inventory/inventory-input.ts`, `inventory/inventory-repository.ts`, `apps/mobile/src/data/index.ts`
- Create: `apps/mobile/src/data/inventory/inventory-settings.test.ts`
- Modify (whole-object literals and change-log fields only): `inventory-create`, `-update`, `-list`, `-restock`, `-use`, `-dispose-adjust`, `-reverse`, `-activity` tests as they break

**Interfaces:**
- Produces (core): `EXPIRY_LEAD_DAYS = [7, 30] as const`; `type ExpiryLeadDays = 7 | 30`; `batchExpiresSoon(expiresOn: string | null, today: string, leadDays: number): boolean` = `expiresOn !== null && expiresOn >= today && addDays(expiresOn, -leadDays) <= today` (`addDays` from `zone-time.ts`).
- Produces (types): `InventoryItem` gains `lowStockThreshold: number | null`, `expiryLeadDays: 7 | 30`, `lowStock: boolean`, `archivedAt: string | null`; `StockBatch` gains `expiresSoon: boolean`; `CreateInventoryItemInput` gains `lowStockThreshold?: number | string | null` and `expiryLeadDays?: 7 | 30`; `UpdateInventoryItemInput` gains the same two.
- Produces (repository): `export const EXPIRY_LEAD_MESSAGE = 'Choose 7 or 30 days.'`, exported from `src/data/index.ts`. `ItemRow` gains `low_stock_threshold_milli`, `expiry_lead_days`, `archived_at` (in `SELECT_ITEM`), which Task 3 reuses.

- [ ] **Step 1: Core spec.** In `inventory-rules.spec.ts`, `describe('batchExpiresSoon')`: `('2026-12-18','2026-12-11',7)` true; `('2026-12-19','2026-12-11',7)` false; `('2027-01-10','2026-12-11',30)` true; `('2026-12-11','2026-12-11',7)` true (today still counts); `('2026-12-10','2026-12-11',7)` false (expired); `(null,'2026-12-11',30)` false.
- [ ] **Step 2: Run** `pnpm --filter @pawcare/core exec vitest run src/inventory-rules.spec.ts` → FAIL (not exported).
- [ ] **Step 3: Implement** the core interface above and export it; `pnpm --filter @pawcare/core build`. Run → PASS.
- [ ] **Step 4: Write `inventory-settings.test.ts`** (use `setupInventory`, `rejection`, `fieldsOf`, `addBatch`). Tests:
  - `starts with no threshold, a 7-day lead and not low` → `create` without the fields gives `lowStockThreshold: null, expiryLeadDays: 7, lowStock: false, archivedAt: null`.
  - `takes a threshold as text or a number and a 30-day lead on create` → `lowStockThreshold: '2.5'` on GRAM gives `2.5`; `expiryLeadDays: 30`; change-log fields `["name","category","unit","petIds","lowStockThreshold","expiryLeadDays"]`.
  - `is low when usable stock reaches the threshold` → TABLET, `initialQuantity: 5`, threshold `5` → `lowStock: true`; threshold `4` → false.
  - `treats a zero threshold as out of usable stock` → threshold `0` with 0 stock → true; with 1 → false.
  - `counts only usable stock` → threshold 5, opening 0, `addBatch` of 10 000 milli expiring `2026-12-10` → `physicalQuantity` 10, `lowStock: true`.
  - `refuses a bad threshold with IN-01's messages` → `-1` "Enter a quantity of 0 or more.", `'1.5'` on TABLET (whole numbers message from core), `'1000000000'` "Enter a quantity up to 999,999,999.999.", `'abc'` "Enter a quantity as a number.", all on `lowStockThreshold`.
  - `refuses a lead other than 7 or 30` → `14` gives `{ expiryLeadDays: ['Choose 7 or 30 days.'] }`; `'7'` is a shape error (`INVALID`); together with a bad name both field errors come in one response.
  - `changes and clears the threshold on update` → set `3` (version 2, fields `["lowStockThreshold"]`), then `null` (version 3, `lowStockThreshold: null`).
  - `changes the lead on update` → `30`, version bumps, fields `["expiryLeadDays"]`; name and lead together log `["name","expiryLeadDays"]`.
  - `writes nothing when the same threshold and lead are resent` → `'3.000'` against a stored 3 returns the item at the same version, no new change-log row.
  - `checks the version before the threshold` → stale version plus threshold `-1` → `CONFLICT`.
  - `marks batches expiring within the lead` → lead 7: batches `2026-12-18` true, `2026-12-19` false, no date false; after update to 30, `2026-12-19` true.
- [ ] **Step 5: Run** `pnpm --filter mobile exec vitest run src/data/inventory/inventory-settings.test.ts` → FAIL.
- [ ] **Step 6: Implement.**
  - `inventory-input.ts`: allow `lowStockThreshold` (create and update: string, number or null, else `INVALID`) and `expiryLeadDays` (number, else `INVALID`).
  - `inventory-repository.ts` `create`: threshold via `toMilli(value, unitOk ? unit : 'GRAM')`, error on `lowStockThreshold`; lead not in `EXPIRY_LEAD_DAYS` → `EXPIRY_LEAD_MESSAGE`; INSERT both columns (lead defaults to 7); change-log fields as the test says.
  - `update`: after the version check, the same rules against `current.unit`; a change is compared in thousandths; fields push `'lowStockThreshold'` then `'expiryLeadDays'` after IN-01's; the UPDATE writes both columns.
  - `toItems`: `lowStock = archived_at === null && threshold !== null && usable_milli <= threshold` (spec: an archived supply is never low); `archivedAt`; `lowStockThreshold` via `fromMilli`.
  - `readItemDetail`: `expiresSoon: batchExpiresSoon(row.expires_on, today, item.expiryLeadDays)`.
  - Update the `InventoryRepository` docs for create/update.
- [ ] **Step 7: Run** the new file, then `src/data/inventory src/data/prescriptions`. Fix whole-object literals in the older tests by adding the new fields (no behaviour change) → PASS.
- [ ] **Step 8: Commit** `IN-04: Set a supply's low-stock threshold and expiry lead`.

### Task 3: `refreshInventoryAlerts` in every inventory write

**Files:**
- Create: `apps/mobile/src/data/inventory/alerts.ts`, `apps/mobile/src/data/inventory/inventory-alerts.test.ts`
- Modify: `inventory/inventory-repository.ts` (`WRITE_TABLES` gains `'inventory_alerts'`; call the refresh), `inventory/inventory-test-setup.ts` (helper below)

**Interfaces:**
- Consumes: Task 1's table, Task 2's columns on read.
- Produces: `export async function refreshInventoryAlerts(c: SqlConnection, deps: DataDeps, ownerId: string, itemId?: string): Promise<void>` in `inventory/alerts.ts` (without `itemId`: every supply of `ownerId`). Test helper `alertRows(db: Database): Promise<{ item_id: string; batch_id: string | null; type: string; episode_number: number; resolved_at: string | null }[]>`, ordered by `opened_at, type, id`.

The rules are the spec's "Alert rules" section. In SQL terms, per supply (scoped by `owner_id`, `today = ownerToday`, `now = deps.now().toISOString()`):
- Low stock: `low = archived_at IS NULL AND threshold IS NOT NULL AND usable_milli <= threshold` (usable as in `SELECT_ITEM`). Low and no open row → insert `episode_number = COALESCE(max, 0) + 1`. Not low and an open row → set `resolved_at = updated_at = now`.
- Resolve open EXPIRING where the batch is empty, `expires_on < today`, or the supply is archived; resolve open EXPIRED where the batch is empty or the supply is archived.
- Insert EXPIRING for batches with `remaining_milli > 0`, supply not archived, `date(expires_on, '-' || lead || ' days') <= today AND today <= expires_on`, and no EXPIRING row ever; insert EXPIRED for `remaining_milli > 0`, `expires_on < today`, not archived, no EXPIRED row ever. Batch rows have `episode_number = 1`. New IDs from `deps.newId()`; `opened_at = created_at = updated_at = now`.

- [ ] **Step 1: Write `inventory-alerts.test.ts`.** A repository at another instant: `createInventoryRepository(data.db, { ...data.deps, now: () => new Date(iso) }, data.ownerId)`. Tests:
  - `opens one low-stock episode when a use reaches the threshold` → TABLET 10, threshold 5; `use` 5 → one `LOW_STOCK` row, episode 1, open; another `use` 1 → still one row.
  - `resolves the episode when a restock lifts stock above the threshold, and opens the next on the next drop` → episode 1 resolved, then episode 2 open.
  - `resolves the episode when a reversal lifts stock above the threshold` (reverse the use).
  - `opens an episode when create starts at or below the threshold`, and `when update sets a threshold above the stock`; `resolves it when update clears the threshold`.
  - `keeps the open episode when the threshold changes while still low` → threshold 5 → 6 with stock 4: same row, still open, no new episode.
  - `opens nothing without a threshold`.
  - `opens an expiring alert for a batch within the lead` → restock `expiresOn: '2026-12-18'` → one `EXPIRING` row for that batch; `'2026-12-19'` → none; no date → none.
  - `treats a batch dated today as expiring, and expired the next day` → batch `2026-12-11`: EXPIRING open; a `restock` of another batch on the same supply from a repository at `2026-12-11T16:00:00Z` (owner date 12-12) → EXPIRING resolved, EXPIRED open for the first batch.
  - `opens only an expired alert for an already expired restock` → `expiresOn: '2026-12-10'`, `confirmExpired: true`.
  - `resolves batch alerts when the batch is emptied` → `dispose` the whole expired batch → EXPIRED resolved.
  - `never reopens a batch alert` → after the dispose above, `reverse` the dispose → still one EXPIRED row, resolved.
  - `keeps an expiring alert open when the lead changes` → lead 30, batch `2026-12-30` → EXPIRING open; update lead to 7 → still open; `get` shows `expiresSoon: false`.
  - `counts a shared supply once` → item linked to Rex and Mochi → one LOW_STOCK row.
  - `writes nothing when the write fails` → `use` more than the stock (`CONFLICT`) and `create` with threshold 5, stock 0 and an unknown unit (`VALIDATION_FAILED`) → `alertRows` unchanged.
  - `writes no change-log row for an alert` → change_log count after a low-stock `use` equals the count from the use alone (one `stock_transaction.use`).
  - `alerts are refreshed on adjust` → adjust down to the threshold opens an episode.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/inventory/inventory-alerts.test.ts` → FAIL (`no such function` / empty rows).
- [ ] **Step 3: Implement `refreshInventoryAlerts`** with the rules above; the per-supply/all-supplies query split is yours.
- [ ] **Step 4: Call it** at the end of `create`, `update` (after a real change), `restock`, and in `use`, `dispose`, `adjust`, `reverse` (wrap: `async (c) => { const r = await recordUse(...); await refreshInventoryAlerts(c, deps, ownerId, dto.itemId); return r; }`). Add `'inventory_alerts'` to `WRITE_TABLES`.
- [ ] **Step 5: Run** the new file, then `src/data/inventory` → PASS.
- [ ] **Step 6: Commit** `IN-04: Open and resolve stock alerts on every inventory write`.

### Task 4: `inventory.archive`

**Files:**
- Modify: `types.ts` (`ArchiveInventoryItemInput { id: string; version: number }`), `inventory/inventory-input.ts` (`parseArchiveInventoryItemInput`: `rejectUnknown(['id','version'])` + `checkIdAndVersion`), `inventory/inventory-repository.ts`, `src/data/index.ts`
- Create: `apps/mobile/src/data/inventory/inventory-archive.test.ts`

**Interfaces:**
- Consumes: `refreshInventoryAlerts` (Task 3).
- Produces: `InventoryRepository.archive(input: ArchiveInventoryItemInput): Promise<InventoryItem>`; `export const ARCHIVE_NOT_EMPTY_MESSAGE` = "This supply still has stock. Use, dispose of or adjust it to 0 before archiving.", exported from `src/data/index.ts` with `ArchiveInventoryItemInput`.

- [ ] **Step 1: Write `inventory-archive.test.ts`.** Tests:
  - `archives an empty supply` → returns `archivedAt` = NOW ISO, version 2, `lowStock: false` even with threshold 0; change-log row `inventory_item.archived`, fields `["archivedAt"]`, entity version 2.
  - `refuses a supply that still has stock` → `VALIDATION_FAILED`, `{ id: [ARCHIVE_NOT_EMPTY_MESSAGE] }`; a supply with only expired stock too; nothing written.
  - `resolves the supply's open alerts` → threshold 0, stock 0 (low episode open) → archive → resolved.
  - `is not found for an unknown, malformed, another owner's or archived supply` → `NOT_FOUND`, `details` null.
  - `checks the version before the stock` → stale version on a supply with stock → `CONFLICT` with `details.current`.
  - `refuses a bad shape` → missing `version`, extra key → `VALIDATION_FAILED`.
  - `keeps history readable` → `get` and `activity` still answer; `list` leaves it out; `update`/`restock` → `NOT_FOUND`; a prescription link stays.
- [ ] **Step 2: Run** → FAIL (`archive is not a function`).
- [ ] **Step 3: Implement `archive`** in `WRITE_TABLES`: parse → read item (`NOT_FOUND` if missing or archived) → version → `physicalQuantity > 0` → `validationFailed({ id: [ARCHIVE_NOT_EMPTY_MESSAGE] })` → UPDATE `archived_at = updated_at = now, version = version + 1 WHERE version = ?` → change log → `refreshInventoryAlerts` → return the item.
- [ ] **Step 4: Run** the file, then `src/data/inventory` → PASS.
- [ ] **Step 5: Commit** `IN-04: Archive an empty supply`.

### Task 5: Refresh in the reminder pass, and the docs

**Files:**
- Modify: `apps/mobile/src/data/reminders/reconcile.ts`, `reminders/reminders-repository.ts` (reconcile's write tables), `inbox/inbox-repository.ts` (`PASS_TABLES`)
- Create: `apps/mobile/src/data/reminders/reconcile-inventory.test.ts`
- Modify (docs): `apps/mobile/AGENTS.md` (inventory line), `docs/design/erd-and-flows.md` (IN-04 note with migration 0017)

**Interfaces:**
- Consumes: `refreshInventoryAlerts(c, deps, ownerId)` (Task 3).

- [ ] **Step 1: Write `reconcile-inventory.test.ts`.** Use `setupInventory` and `createRemindersRepository` at a later instant. Tests:
  - `opens an expiring alert when the date reaches the lead` → batch `2026-12-25` (lead 7) has no alert at NOW; `reconcile()` at `2026-12-18T02:00:00Z` → EXPIRING open.
  - `opens an expired alert and resolves the expiring one the day after expiry` → then `reconcile()` at `2026-12-26T02:00:00Z`.
  - `opens a low-stock episode when a batch expiry drops usable stock` → threshold 5, one batch of 10 expiring `2026-12-12`; `reconcile()` at `2026-12-13T02:00:00Z` → LOW_STOCK open.
  - `leaves another owner's supplies alone` → `addOtherOwnerItem` then set its threshold to 10 000 milli in SQL; `reconcile()` → no alert rows for that owner.
  - `does nothing before profile setup` → `openTestData` (not ready), item inserted in SQL with an expired batch → no rows after `reconcile()`.
  - `tells watchers of inventory_alerts` → `db.subscribe` sees `'inventory_alerts'` after `reconcile()`.
- [ ] **Step 2: Run** `pnpm --filter mobile exec vitest run src/data/reminders/reconcile-inventory.test.ts` → FAIL.
- [ ] **Step 3: Implement:** in `reconcile`, after the `ctx === null` return and before `generateDoses`, `await refreshInventoryAlerts(c, deps, ownerId)` (comment: IN-04, alerts follow the date); add `'inventory_alerts'` to the reminders repository's reconcile tables and to `PASS_TABLES`.
- [ ] **Step 4: Run** the file, then `src/data/reminders src/data/inbox` → PASS.
- [ ] **Step 5: Docs.** AGENTS.md inventory line: `(IN-01–IN-04)`; `create`/`update` take `lowStockThreshold?` (as a quantity; `null` clears) and `expiryLeadDays?` (7 or 30, `EXPIRY_LEAD_MESSAGE`); items carry `lowStock` (show "Low stock" as text, not colour alone), `archivedAt` and batches `expiresSoon`; `archive({ id, version })` needs zero physical stock (`ARCHIVE_NOT_EMPTY_MESSAGE` on `id`: offer use, dispose or adjust), has no undo, and an archived supply opened from history is read-only; replace "Thresholds and the expiry lead come with IN-04" with that; delivery of alerts is RM-02-IN; screens `IN-04-APP`. erd-and-flows: IN-04 implemented on the phone in 0017, delivery pending RM-02-IN.
- [ ] **Step 6: Full check** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test` → all pass (e2e only if the API changed; it doesn't).
- [ ] **Step 7: Commit** `IN-04: Refresh stock alerts in the reminder pass and describe them for the app`.

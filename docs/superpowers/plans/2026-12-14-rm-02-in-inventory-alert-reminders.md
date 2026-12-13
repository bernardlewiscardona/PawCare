# RM-02-IN Inventory Alert Reminders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn each open IN-04 stock alert into one reminder (inbox item + generic notification)
at the owner's next daily reminder time, through the RM-02 reminder pass.

**Architecture:** A fourth source adapter, `inventorySource`, gives the reminder pass one desired
occurrence per open alert, keyed `inventory-alert:{alertId}`. Each alert gets its own
`reminder_schedules` row through the existing `inventory_alert_id` column. The engine, inbox and
`checkSourceIn` learn about that column. The inbox shows supply items with no pet. The runner
watches `inventory_items`.

**Tech Stack:** TypeScript, expo-sqlite (SQLCipher) behind `src/data`, Vitest with node SQLite,
`@pawcare/core` time helpers (`nextDeliveryAt`).

**Spec:** `docs/superpowers/specs/2026-12-14-rm-02-in-inventory-alert-reminders-design.md`
(approved 14 Dec 2026). Read it with this plan.

## Global Constraints

- All paths below are under `apps/mobile/src/` unless they start with `docs/` or `apps/`.
- Phone data layer only. Don't change `apps/api` or any screen (`src/app`, `src/components`).
- Kind name `'INVENTORY'`. Occurrence key `inventory-alert:{alertId}`.
- `plannedTrigger = nextDeliveryAt(prefs.dateOnlyDeliveryTime, zone, new Date(opened_at)).instant`.
- `lateTrigger = nextDeliveryAt(prefs.dateOnlyDeliveryTime, zone, now).instant`, never null.
- No `expiresAt`.
- An unwanted pending `INVENTORY` occurrence is `CANCELED` only while `trigger_at_utc > now`.
  It is never `SUPPRESSED` by step 4, and it never sets `suppressed_by_archive`.
- Copy, verbatim: `INVENTORY_DONE_MESSAGE = 'Record a use or restock from the supply.'`
- Notification content is unchanged and generic. Reminder writes add no `change_log` rows.
  Inbox actions keep their existing `change_log` rows.
- A reminder action never writes `stock_batches`, `stock_transactions` or `stock_entries`.
- Commits: `RM-02-IN: <imperative summary>`, no Claude trailers. Branch
  `RM-02-IN-inventory-alert-reminders`.
- Nothing here changes `packages/core`, so no core rebuild is needed.
- Test clock: owner zone `Asia/Manila` (UTC+8, no DST), delivery time `09:00`.
  - `setupInventory`'s `NOW` is `2026-12-11T02:00:00Z`, which is 10:00 Manila.
  - An alert opened at `NOW` reminds at `2026-12-12T01:00:00.000Z`.

## Review Focus

1. **Owner zone change while a supply reminder is pending.** It should move to the next
   delivery time after the alert opened, in the new zone. → Task 2 test "follows a zone change".
2. **Another owner's alerts.** They must never produce or move this owner's reminders. → Task 2
   test "ignores another owner's alerts".
3. **A snooze follow-up of a supply item whose alert then resolves.** The pending follow-up
   should be canceled, not delivered. → Task 4 test "cancels a pending follow-up once the alert
   resolves".
4. **Archiving a pet linked to the supply.** The supply's items must stay in the inbox. → Task 4
   test "an archived pet doesn't hide supply items".
5. **Renaming the supply after delivery.** The inbox title should follow the current name.
   → Task 4 test "shows the supply's current name".

---

### Task 1: Same-owner link for `reminder_schedules.inventory_alert_id` (migration 0018)

**Files:**
- Create: `data/migrations/0018-inventory-reminder-link.ts`
- Modify: `data/migrations/index.ts` (import and append `migration0018`)
- Test: `data/migrations/schema-0018.test.ts`

**Interfaces:**
- Produces: `migration0018: Migration` (`version: 18`, `name: 'inventory-reminder-link'`).
  Triggers `reminder_schedules_inventory_alert_insert` and
  `reminder_schedules_inventory_alert_update`.

- [ ] **Step 1: Write the failing schema test.** Copy `schema-0017.test.ts`'s setup: `insert`,
  `addItem`, `addBatch`, `addAlert` (returning the alert id), the owners `OWNER` and
  `OTHER_OWNER`, and migrating to `LATEST_VERSION`. Add a helper `addSchedule(alertId, ownerId =
  OWNER)` that inserts `reminder_schedules (id, owner_id, inventory_alert_id, created_at,
  updated_at)`. Tests:
  - `accepts the owner's own alert`: `addSchedule(alertId)` resolves.
  - `refuses a missing alert`: `addSchedule(newId())` rejects with
    `/inventory alert must belong to the same owner/`.
  - `refuses another owner's alert`: an alert on `OTHER_OWNER`'s item, then
    `addSchedule(itsId, OWNER)`, rejects with the same message.
  - `refuses moving a schedule to another owner's alert`: an `UPDATE reminder_schedules SET
    inventory_alert_id = ?` to the other owner's alert rejects.
  - `leaves care-record and custom schedules alone`: a schedule with `inventory_alert_id` NULL
    is not checked. Use a custom schedule as in `schema-0010.test.ts`, or assert the trigger's
    `WHEN` through a row with `inventory_alert_id IS NULL`.
  - `is version 18`: `LATEST_VERSION` is `18`.
- [ ] **Step 2: Run it and see it fail.**
  `pnpm --filter mobile exec vitest run src/data/migrations/schema-0018.test.ts`. Expected:
  FAIL (no triggers, and `LATEST_VERSION` is 17).
- [ ] **Step 3: Write `0018-inventory-reminder-link.ts`.**
  - Two triggers in the shape of 0015's `prescriptions_inventory_item_insert` and `_update`:
    - `BEFORE INSERT ON reminder_schedules`, and `BEFORE UPDATE OF inventory_alert_id, owner_id
      ON reminder_schedules`;
    - `WHEN NEW.inventory_alert_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inventory_alerts
      WHERE owner_id = NEW.owner_id AND id = NEW.inventory_alert_id)`;
    - `RAISE(ABORT, 'reminder schedule inventory alert must belong to the same owner')`.
  - Header comment:
    - why there are triggers and no FK (a rebuild of 0006's table);
    - RM-02-IN;
    - FN-02 deletes `reminder_occurrences`, `notification_handoffs` and `reminder_schedules`
      before `inventory_alerts`.
- [ ] **Step 4: Run the test and the existing schema tests.**
  `pnpm --filter mobile exec vitest run src/data/migrations`. Expected: PASS.
- [ ] **Step 5: Commit.** `RM-02-IN: Check that a reminder schedule's stock alert is the owner's`.

---

### Task 2: Inventory source in the reminder pass

**Files:**
- Create: `data/reminders/inventory-source.ts`
- Modify: `data/reminders/source.ts`, `data/reminders/reconcile.ts`,
  `data/reminders/reminders-repository.ts` (`DEFAULT_ADAPTERS`),
  `data/inventory/inventory-test-setup.ts` (helper)
- Test: `data/reminders/inventory-reminders.test.ts`

**Interfaces:**
- Consumes: Task 1's trigger (schedule inserts must use the owner's own alert).
- Produces:
  - `ReminderKind = 'VACCINE' | 'PRESCRIPTION' | 'CUSTOM' | 'APPOINTMENT' | 'INVENTORY'`;
  - `inventoryAlertKey(alertId: string): string` returning `inventory-alert:${alertId}`;
  - `inventorySource: SourceAdapter` (kind `'INVENTORY'`, `SourceRef.id` = alert id);
  - test helper `supplyReminders(db)` in `inventory-test-setup.ts`:
    `Promise<{ id: string; alert_id: string; item_id: string; alert_type: string;
    occurrence_key: string; trigger_at_utc: string; state: string; available_at: string |
    null }[]>`, joining occurrences → schedules (`inventory_alert_id`) → `inventory_alerts`,
    ordered by `o.rowid`.

- [ ] **Step 1: Write the failing tests** in `inventory-reminders.test.ts`. Use `setupInventory`
  and a `passAt(data, iso)` helper, as `reconcile-inventory.test.ts` does. Write a helper
  `lowSupply(data, extra = {})` that calls `data.inventory.create({ name: 'Pills', category:
  'MEDICATION', unit: 'TABLET', initialQuantity: 3, lowStockThreshold: 5, ...extra })`. The
  supply is low from creation. Tests:
  - `reminds of a low-stock alert at the next delivery time after it opened`: after
    `passAt(NOW)`, `supplyReminders` equals one row
    `{ alert_type: 'LOW_STOCK', occurrence_key: 'inventory-alert:' + alert_id, trigger_at_utc:
    '2026-12-12T01:00:00.000Z', state: 'PENDING' }`.
  - `reminds the same day when the alert opens before the delivery time`: use
    `openReadyTestData({ now: new Date('2026-12-11T00:30:00Z') })`, `lowSupply`, then a pass.
    Expect the trigger `'2026-12-11T01:00:00.000Z'`.
  - `delivers it once`:
    - pass at `NOW`, then at `'2026-12-12T01:01:00Z'`;
    - the state is `AVAILABLE`, `available_at` is `'2026-12-12T01:01:00.000Z'`;
    - a third pass returns `{ added: 0 }` and leaves one row.
  - `one reminder each for a batch's expiring and expired alerts`:
    - `restock({ itemId, quantity: 1, expiresOn: '2026-12-15' })` on a GRAM supply, then passes
      at `NOW`, `'2026-12-12T01:01:00Z'` and `'2026-12-16T02:00:00Z'`;
    - the rows are EXPIRING `AVAILABLE` at `'2026-12-12T01:00:00.000Z'`, then EXPIRED `PENDING`
      at `'2026-12-17T01:00:00.000Z'`.
  - `cancels the reminder when restocking resolves the alert first`: after `passAt(NOW)`, run
    `restock({ itemId, quantity: 10 })` and `passAt(NOW + 1 min)`. The state is `CANCELED`.
  - `cancels the reminder when the supply is archived`: `lowSupply(data, { initialQuantity: 0 })`,
    a pass, `archive({ id, version })`, then a pass. The state is `CANCELED`.
  - `still delivers a passed trigger after the alert resolves`:
    - `passAt(NOW)`, then `remindersAt(NOW).recordHandoffs([id])`;
    - a restock through an inventory repository clocked at `'2026-12-12T01:30:00Z'`
      (`createInventoryRepository(db, { ...deps, now }, ownerId)`);
    - `passAt('2026-12-12T01:31:00Z')`;
    - the state is `AVAILABLE` and `available_at` is `'2026-12-12T01:00:00.000Z'`.
  - `gives a new low-stock episode its own reminder`:
    - pass; restock 10 (resolves); pass; `use({ itemId, quantity: 9 })` (episode 2); pass;
    - there are two rows with different `alert_id`: the first `CANCELED`, the second `PENDING`.
  - `moves a pending reminder when the delivery time changes, either way`:
    - `reminderPreferences.update({ version, dateOnlyDeliveryTime: '10:00' })` → trigger
      `'2026-12-12T02:00:00.000Z'`;
    - then `'18:00'` → `'2026-12-11T10:00:00.000Z'`;
    - pass at `NOW` after each.
  - `never repeats a delivered reminder after a time change`: deliver it, change the time to
    `'10:00'`, pass. There is still one row, `AVAILABLE`.
  - `follows a zone change` (Review Focus 1): `owner.update({ version, timeZone:
    'Europe/London' })`, then a pass at `NOW`. The trigger is `'2026-12-11T09:00:00.000Z'`.
  - `one reminder for a supply shared by several pets`: `petIds: [rex.id, mochi.id]` gives one
    row.
  - `ignores another owner's alerts` (Review Focus 2): `addOtherOwnerItem`, give it a threshold
    with SQL so a pass opens its alert, then pass. `supplyReminders` has only this owner's row.
    Also assert that every `reminder_schedules.owner_id` is `ownerId`.
- [ ] **Step 2: Run and see them fail.**
  `pnpm --filter mobile exec vitest run src/data/reminders/inventory-reminders.test.ts`.
  Expected: FAIL (no reminder rows).
- [ ] **Step 3: Add `'INVENTORY'` to `ReminderKind`** (`source.ts`). Update the `SourceRef` doc:
  for `INVENTORY`, `inventory_alert_id`.
- [ ] **Step 4: Write `inventory-source.ts`.**
  - `inventoryAlertKey` as above.
  - `inventorySource.desired` reads `inventory_alerts a JOIN inventory_items i` (same owner):
    `a.owner_id = ? AND a.resolved_at IS NULL AND i.archived_at IS NULL`, ordered by
    `a.opened_at, a.id`.
  - It maps each row to `{ source: { kind: 'INVENTORY', id: a.id }, occurrenceKey, plannedTrigger,
    lateTrigger }` per Global Constraints.
- [ ] **Step 5: Teach `reconcile.ts` the third source column.**
  - `scheduleSourceRef` takes `inventory_alert_id` (add it to the `deliverDue` SELECT) → `{ kind:
    'INVENTORY', id }`.
  - `scheduleSource` looks up by `inventory_alert_id` for `INVENTORY`, and inserts
    `reminder_schedules (id, owner_id, inventory_alert_id, created_at, updated_at)`.
  - `retireObsolete`:
    - `careKinds` excludes `'INVENTORY'` as well as `'CUSTOM'`;
    - add `readRetirableInventory(p)`: pending occurrences joined to schedules and
      `inventory_alerts`, with `trigger_at_utc > p.now`, `kind 'INVENTORY'`, `source_id` = alert
      id;
    - cancel each row whose root key isn't wanted. Use `setState(…, 'CANCELED')` and count it in
      `result.canceled`, without `retireRows`, which would suppress on `archived_at`. Snooze
      follow-ups go by `rootKey`, as in `retireRows`.
- [ ] **Step 6: Add `inventorySource` to `DEFAULT_ADAPTERS`** (last in the list).
- [ ] **Step 7: Run the reminders tests.**
  `pnpm --filter mobile exec vitest run src/data/reminders src/data/inventory`. Expected: PASS,
  including the existing `reconcile*.test.ts`.
- [ ] **Step 8: Commit.** `RM-02-IN: Remind of open stock alerts at the daily reminder time`.

---

### Task 3: Opening a supply reminder (`checkSource`)

**Files:**
- Modify: `data/types.ts` (`SourceCheck`), `data/reminders/reminders-repository.ts`
  (`checkSourceIn`)
- Test: `data/reminders/inventory-check-source.test.ts`

**Interfaces:**
- Consumes: `inventoryAlertKey`, `supplyReminders` (Task 2).
- Produces: `SourceCheck` gains `| { available: true; kind: 'INVENTORY'; itemId: string }`.

- [ ] **Step 1: Write the failing tests.** Use `setupInventory`, a low supply and a pass at
  `NOW`. The occurrence ID comes from `supplyReminders`.
  - `opens the supply while the alert is open`: `data.reminders.checkSource(id)` equals
    `{ available: true, kind: 'INVENTORY', itemId }`.
  - `still opens the supply after the alert resolved`: deliver it (pass at
    `'2026-12-12T01:01:00Z'`), restock 10 and pass. The result is still available with
    `itemId`.
  - `is unavailable once the supply is archived`: with a zero-stock low supply, deliver, then
    archive. The result is `{ available: false }`.
  - `is unavailable for a canceled reminder`: resolve before the trigger, pass.
    `{ available: false }`.
  - `is unavailable for unknown, malformed or another owner's IDs`: `crypto.randomUUID()`,
    `'nope'`, and another owner's supply occurrence (an alert of `addOtherOwnerItem`, plus an
    `AVAILABLE` occurrence on its schedule, written by SQL). Each is exactly
    `{ available: false }`.
- [ ] **Step 2: Run and see them fail.**
  `pnpm --filter mobile exec vitest run src/data/reminders/inventory-check-source.test.ts`.
- [ ] **Step 3: Extend `checkSourceIn`.**
  - Source ID is `COALESCE(s.care_record_id, s.custom_reminder_id, s.inventory_alert_id)`.
  - The kind `CASE` gives `'INVENTORY'` when `s.inventory_alert_id IS NOT NULL`.
  - The `WHERE` admits `s.inventory_alert_id IS NOT NULL`.
  - Branch `INVENTORY`: the root key must equal `inventoryAlertKey(source_id)`. Then read
    `inventory_alerts a JOIN inventory_items i` with `a.owner_id = ? AND a.id = ? AND
    i.archived_at IS NULL`, with no check on `resolved_at`. Return `{ available: true, kind:
    'INVENTORY', itemId: i.id }`, or unavailable.
  - Add the `SourceCheck` variant with a one-line doc ("RM-02-IN: open the supply; the alert may
    have resolved").
- [ ] **Step 4: Run the reminders tests.** `pnpm --filter mobile exec vitest run
  src/data/reminders`. Expected: PASS.
- [ ] **Step 5: Commit.** `RM-02-IN: Open a supply reminder's supply while it isn't archived`.

---

### Task 4: Supply items in the inbox

**Files:**
- Modify:
  - `data/types.ts` (`InboxItem`)
  - `data/inbox/inbox-repository.ts`
  - `data/inbox/inbox-test-setup.ts` (helpers)
  - `data/inbox/inbox-list.test.ts` (`common` gains `stockAlert: null`)
  - `data/index.ts`: export `INVENTORY_DONE_MESSAGE` wherever `APPOINTMENT_SNOOZE_MESSAGE` is
    exported.
- Test: `data/inbox/inbox-inventory.test.ts`

**Interfaces:**
- Consumes: Task 2's source and schedules, and Task 3's `checkSourceIn`.
- Produces:
  - `InboxItem.kind` adds `'INVENTORY'`;
  - `petId: string | null` and `petName: string | null`;
  - `stockAlert: { type: 'LOW_STOCK' | 'EXPIRING' | 'EXPIRED'; itemId: string; expiresOn:
    string | null } | null`;
  - `INVENTORY_DONE_MESSAGE` (exported string, see Global Constraints);
  - test helpers in `inbox-test-setup.ts`:
    - `SUPPLY_FIRES = '2026-12-03T01:00:00.000Z'`;
    - `addLowSupply()`: creates `{ name: 'Heartworm chews', category: 'MEDICATION', unit:
      'PIECE', initialQuantity: 1, lowStockThreshold: 2, petIds: [pet.id] }` at `START`, runs
      `pass(START)`, and returns `{ item, triggerAt: SUPPLY_FIRES, row }`. `row` reads the root
      occurrence of the item's open LOW_STOCK alert;
    - `firedSupply(at = plus(SUPPLY_FIRES, 1))`: as the other `fired…` helpers.

- [ ] **Step 1: Write the failing tests** in `inbox-inventory.test.ts`:
  (For `gives batch alerts…`, use a second supply with no threshold, so only its batch alerts.)
  - `lists a supply item with no pet`: after `firedSupply()`, `inboxAt(plus(SUPPLY_FIRES, 2))
    .list()` has one item equal to `{ id, kind: 'INVENTORY', petId: null, petName: null, title:
    'Heartworm chews', triggerAt: SUPPLY_FIRES, availableAt: plus(SUPPLY_FIRES, 1), delayed:
    false, readAt: null, doneAt: null, snoozedUntil: null, snoozedFromId: null, stockAlert: {
    type: 'LOW_STOCK', itemId: item.id, expiresOn: null } }`.
  - `gives batch alerts their expiry date`: restock a dated batch inside the lead
    (`expiresOn: '2026-12-08'` at `START`) and fire it. Expect `stockAlert: { type: 'EXPIRING',
    itemId, expiresOn: '2026-12-08' }`.
  - `leaves supply items out of a pet's filter, not out of the count`: `list({ petId: pet.id })`
    has no `INVENTORY` item, and `unreadCount()` is `1`.
  - `opens and marks it read`: `open(id)` returns the item with `readAt` set and `source:
    { available: true, kind: 'INVENTORY', itemId }`. `occurrenceChanges()` has one
    `reminder_occurrence.read`.
  - `snoozes while the alert is open`: `snooze(id)` returns `triggerAt: plus(now, 15)`.
  - `refuses a snooze once the alert resolved`: restock 5 first, then `snooze` rejects with
    `CONFLICT` and `'This reminder is no longer available.'`.
  - `cancels a pending follow-up once the alert resolves` (Review Focus 3): snooze, restock 5,
    pass. The follow-up's state is `CANCELED`.
  - `refuses Mark done`: `markDone(id)` rejects with `CONFLICT` and `INVENTORY_DONE_MESSAGE`.
  - `dismisses it`: `dismiss(id)`, then `list()` is empty.
  - `never changes stock`: `ledgerCounts` minus `change_log` (from `inventory-test-setup.ts`) is
    unchanged across open, snooze, dismiss and a refused markDone.
  - `an archived supply hides its items`:
    - set up an empty supply (`initialQuantity: 0`, `lowStockThreshold: 0`), fire it, then
      archive it;
    - `list()` is empty and `unreadCount()` is `0`;
    - `open(id)` is `{ item: null, source: { available: false } }`;
    - `dismiss(id)` rejects with `NOT_FOUND`.
  - `an archived pet doesn't hide supply items` (Review Focus 4): archive `pet` with SQL, and
    `list()` still has the item.
  - `shows the supply's current name` (Review Focus 5): `inventory.update({ id, version, name:
    'Chews' })`, and the item's `title` is `'Chews'`.
- [ ] **Step 2: Run and see them fail.**
  `pnpm --filter mobile exec vitest run src/data/inbox/inbox-inventory.test.ts`.
- [ ] **Step 3: Change `InboxItem`** in `types.ts` as in Interfaces. Doc lines:
  - `petId` and `petName` are null for `INVENTORY` (a household item);
  - `title` is the supply name for `INVENTORY`;
  - `stockAlert` is set only for `INVENTORY`.
- [ ] **Step 4: Update `inbox-repository.ts`.**
  - `FROM_DELIVERED`:
    - `LEFT JOIN inventory_alerts ia` (same owner, `s.inventory_alert_id`), and `LEFT JOIN
      inventory_items ii` (same owner, `ia.item_id`), and `LEFT JOIN stock_batches sb` (same
      owner, `ia.batch_id`);
    - the pets join becomes `LEFT JOIN`;
    - visibility is `(s.inventory_alert_id IS NOT NULL AND ii.archived_at IS NULL) OR
      (s.inventory_alert_id IS NULL AND p.id IS NOT NULL AND p.archived_at IS NULL AND (…the
      existing kind check…))`.
  - `ITEM_COLUMNS`:
    - the kind `CASE` gives `'INVENTORY'` first;
    - the title uses `ii.name` for `INVENTORY`;
    - add `ia.type AS alert_type`, `ia.item_id AS alert_item_id` and `sb.expires_on AS
      alert_expires_on`.
  - `toItem` builds `stockAlert`.
  - `list({ petId })`: the filter `p.id = ?` already drops rows with no pet. Keep it, and check
    the cursor query too.
  - `probe` returns `hidden` (0/1), using the same visibility rule. `open` uses `hidden === 0`
    instead of `pet_archived === 0`.
  - `snooze`'s `source_id` reads `COALESCE(s.custom_reminder_id, s.care_record_id,
    s.inventory_alert_id)`.
  - `markDone`: before the existing non-custom refusal, `if (item.kind === 'INVENTORY') throw
    conflict(INVENTORY_DONE_MESSAGE, item)`.
  - Update the `InboxRepository` JSDoc lines that say "pet not archived" to cover supply items.
- [ ] **Step 5: Add `stockAlert: null` to `common` in `inbox-list.test.ts`.**
- [ ] **Step 6: Run the inbox and reminders tests.**
  `pnpm --filter mobile exec vitest run src/data/inbox src/data/reminders`. Expected: PASS.
- [ ] **Step 7: Commit.** `RM-02-IN: Show supply reminders in the inbox as household items`.

---

### Task 5: The runner watches inventory writes

**Files:**
- Modify: `lib/reminder-runner.ts` (`WATCHED_TABLES`)
- Test: `lib/reminder-runner.test.ts`

- [ ] **Step 1: Write the failing test** `watches inventory items, but not the alerts the pass
  writes`, in the shape of the `dose_occurrences` test:
  - `WATCHED_TABLES` contains `'inventory_items'` and not `'inventory_alerts'`;
  - after `start()`, `emit('inventory_alerts')` leaves `runs` at 1;
  - `emit('inventory_items')` makes it 2.
- [ ] **Step 2: Run it and see it fail.**
  `pnpm --filter mobile exec vitest run src/lib/reminder-runner.test.ts`.
- [ ] **Step 3: Add `'inventory_items'` to `WATCHED_TABLES`**, with a comment: every inventory
  write declares it, and the pass doesn't.
- [ ] **Step 4: Run it and see it pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `RM-02-IN: Run the reminder pass after inventory writes`.

---

### Task 6: Docs, decisions and backlog

**Files:**
- Modify: `apps/mobile/AGENTS.md`, `docs/design/erd-and-flows.md`, `docs/decisions.md`,
  `docs/backlog.csv`

- [ ] **Step 1: `apps/mobile/AGENTS.md`.**
  - In the `inbox` bullet:
    - supply reminders are `kind: 'INVENTORY'` with `petId` and `petName` null, `title` the
      supply name, and `stockAlert { type, itemId, expiresOn }` for the wording;
    - they are not in `list({ petId })` but are in `unreadCount()`;
    - `open` gives `source: { available: true, kind: 'INVENTORY', itemId }` while the supply
      isn't archived ("Open supply");
    - `markDone` is refused with `INVENTORY_DONE_MESSAGE`;
    - snooze works only while the alert is open;
    - an archived supply hides its items;
    - add `'inventory_items'` and `'inventory_alerts'` to the inbox watch list.
  - In the `inventory` bullet, replace "the data layer has no alert list yet: inbox items and
    notifications at the daily reminder time come with RM-02-IN" with: each open alert reminds
    once, at the first daily reminder time after it opened (RM-02-IN); expiry-driven alerts open
    at the first reminder pass on or after their day, which needs the app to run.
  - In the runner text, it watches `inventory_items`.
- [ ] **Step 2: `docs/design/erd-and-flows.md`.** In the IN-04 row, replace "Delivering alerts as
  reminders is RM-02-IN" with "RM-02-IN (14 Dec 2026) delivers each open alert as one reminder
  (`inventory-alert:{alertId}`) at the daily reminder time; migration 0018 adds same-owner
  triggers on `reminder_schedules.inventory_alert_id`".
- [ ] **Step 3: `docs/decisions.md`.** Add a 14 Dec 2026 entry:
  - RM-02-IN approved with its design path;
  - supply reminders are household inbox items with no pet, amending RM-04's "items show pet"
    and the RM-04 design's "needs no change";
  - expiry reminders start from the first app open on or after the warning day (an accepted
    limitation; the alternative was rejected);
  - the "Our calls" list, in one line each;
  - IN-04 marked Done with that limitation.
- [ ] **Step 4: `docs/backlog.csv`.**
  - `RM-02-IN` → `Done`, and point its Spec column at the design;
  - `IN-04` → `Done`;
  - `RM-04-APP`'s title gains ", with supply reminders (no pet, Open supply, no Mark done)", and
    its dependencies gain `RM-02-IN`.
- [ ] **Step 5: Commit.** `RM-02-IN: Document supply reminders and mark RM-02-IN and IN-04 Done`.

---

### Task 7: Verification

- [ ] **Step 1: Run the full check from the repo root.**
  `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e`.
  Expected: every step exits 0. If `test:e2e` needs PostgreSQL, start it with `docker compose up
  -d db` first. If format fails, run `pnpm format`, then re-run.
- [ ] **Step 2: Run `/spec-check RM-02-IN`, and the `spec-reviewer` agent on `git diff
  main...HEAD`.** Fix what they confirm, or record why not.
- [ ] **Step 3: Commit any fixes.** `RM-02-IN: <what the fix does>`.

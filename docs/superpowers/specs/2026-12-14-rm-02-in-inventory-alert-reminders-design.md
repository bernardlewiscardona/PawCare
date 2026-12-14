# RM-02-IN — Inventory alert reminders

Date: 14 Dec 2026 · Status: approved 14 Dec 2026 · Ticket: RM-02-IN · Branch:
`RM-02-IN-inventory-alert-reminders` · Spec: `docs/spec/epics/RM.md` (RM-02, RM-04),
`docs/spec/epics/IN.md` (IN-04), `docs/spec/00-overview.md` (shared requirements). Builds on the
RM-02, RM-04 and IN-04 designs (`2026-12-04-rm-02-source-reminders-design.md`,
`2026-12-08-rm-04-reminder-inbox-design.md`, `2026-12-14-in-04-stock-alerts-design.md`).

## Intent

IN-04 stores stock alerts (`inventory_alerts`): one per low-stock episode of a supply, and one
"expiring" and one "expired" alert per dated batch. Nothing tells the owner about them yet.
RM-02-IN turns each open alert into one reminder through the RM-02 engine. The reminder is an
inbox item, plus a generic phone notification when push is on, at the owner's daily reminder
time. Owners hear about supplies running low or going off without opening Supplies.

This is the integration adapter IN-04 is waiting on. IN-04 is marked Done when this lands
(CLAUDE.md: don't mark a story Done while an adapter it lists is missing).

## Decided by the owner

- **14 Dec 2026 (IN-04):** alerts, low stock included, are delivered at the owner's daily reminder
  time (`dateOnlyDeliveryTime`, default 09:00).
- **14 Dec 2026 (this ticket):** a supply alert is a **household inbox item with no pet**. It has
  no pet ID or name, and it shows in the unfiltered inbox only, never under a pet's filter.
  Archiving a pet never hides it. Option rejected: listing it under each linked pet's filter with
  the linked pets' names.
  - This amends RM-04, whose first criterion says inbox items "show pet", and RM-04's design,
    which said the inbox "needs no change" for inventory alerts.
- **14 Dec 2026:** the approach and the behaviour calls below, as proposed in the conversation.
- **14 Dec 2026 (builder check): expiry reminders start from the first app open on or after the
  warning day.** Accepted limitation. Expiring and expired alerts are opened by the reminder pass,
  and the pass only runs while the app is open (at start, on return to the foreground, after
  watched writes, and at the foreground timer, which includes local midnight). A reminder is tied
  to its alert, so nothing can be handed to the OS before the alert exists. If the owner doesn't
  open the app on the warning day, the alert opens at the next app open and reminds at the next
  delivery time after that. Low stock isn't affected: its alerts open during an inventory write,
  so the app is open.
  - Rejected: predicting expiry reminders from batch dates and handing them to the OS ahead of
    time, as vaccines are. That needs a reminder schedule before its alert exists. It would mean
    either a phone-only batch link on `reminder_schedules`, which breaks "uploads as a copy", or
    creating alerts early, which changes IN-04.
  - IN-04's third criterion ("when the owner-local alert day/time arrives, then one
    upcoming-expiry alert is generated") is met when the app runs on that day. Otherwise the alert
    is late as described. IN-04's Done note in `docs/decisions.md` says so.

## Goals, non-goals, anti-goals

- Goals:
  - One reminder per open alert, never repeated for the same alert, at the next daily reminder
    time after the alert opens.
  - A reminder whose alert resolves before it fires is canceled.
  - Supply reminders in the inbox: list, unread count, open, dismiss and snooze.
  - An inventory write that opens an alert schedules its reminder straight away.
- Non-goals:
  - Screens. The supply row in the inbox, its wording and the "Open supply" button belong to
    `RM-04-APP`. Notification tap routing belongs to `RM-02-APP`.
  - Any change to when or how alerts open and resolve. That is IN-04's `refreshInventoryAlerts`,
    unchanged.
  - Pet-scoped supply reminders (rejected above).
- Anti-goals:
  - A reminder never records a use, disposal, adjustment or restock. Nothing changes stock.
  - No supply name, quantity or pet on the lock screen. Notification content stays RM-02's generic
    `PawCare` / `You have a PawCare reminder`, data `{ occurrenceId }`.
  - No second reminder while the same alert stays open, even after a delivery-time or zone
    change.

## Approaches

- **Chosen: a fourth source adapter in the reminder pass.** `inventorySource` reads open alerts
  and returns one desired occurrence per alert. The pass (`reconcile`) schedules, cancels and
  delivers them as it does for vaccines, doses, custom reminders and visits. The pass already
  runs `refreshInventoryAlerts` first, so it sees today's alerts.
- Rejected:
  - **Writing reminders when an alert opens or resolves** (inside `refreshInventoryAlerts`).
    Delivery-time and zone changes must move pending reminders too, and only the pass does that.
    RM-02 chose the pass for the same reason.
  - **Deriving inbox items from `inventory_alerts` with no stored occurrences.** There would be
    no notifications, and no read, dismissed or snoozed state.

## Design

### Source (`src/data/reminders/inventory-source.ts`)

- `ReminderKind` gains `'INVENTORY'`. `SourceRef { kind: 'INVENTORY', id }` names an
  `inventory_alerts.id`.
- **Sources:** this owner's alerts with `resolved_at IS NULL` whose supply has
  `archived_at IS NULL`. (`refreshInventoryAlerts` already resolves an archived supply's alerts;
  the supply check is a guard.) Order by `opened_at`, then `id`.
- **`occurrenceKey`:** `inventory-alert:{alertId}`. One key per alert, so a new low-stock episode
  is a new alert and a new reminder, while a supply that stays low keeps its one alert.
- **`plannedTrigger` and `lateTrigger`:** both are `nextDeliveryAt(dateOnlyDeliveryTime, zone,
  now).instant`, the next delivery time. The pass runs when an alert opens, so this is the first
  delivery time after the alert opened. An alert opened before 09:00 reminds at 09:00 that day,
  and one opened after 09:00 reminds at 09:00 the next day.
  - It changes only once it has passed, and by then the stored reminder has fired, so a changed
    delivery time or zone moves a pending reminder in either direction.
  - *(Final review, 14 Dec 2026: the approved version used the first delivery time after
    `opened_at`. Once a settings change put that time in the past, the engine kept the old row
    as a "late adjustment", and the reminder could fire at 01:00 in a new zone. While that time
    is still ahead, the two formulas give the same instant.)*
- **No `expiresAt`.**
- The engine's existing rules then apply unchanged:
  - A delivered key is never reminded again.
  - A pending row whose trigger has passed waits for step 5.
  - A pending row ahead of a changed delivery time or zone moves (`schedule_version` bump).

### Engine changes (`reconcile.ts`)

- **Schedules:** one `reminder_schedules` row per alert, keyed by the existing `inventory_alert_id`
  column (UNIQUE; the 0006 CHECK already allows exactly one source column). `scheduleSource` finds
  and inserts by that column for `INVENTORY`. `scheduleSourceRef` maps `inventory_alert_id` back
  to `{ kind: 'INVENTORY' }`. `enabled` and `suppressed_by_archive` are never set for these
  schedules; the engine's skip still applies if they were.
- **Step 4, retiring:** a pending `INVENTORY` occurrence whose key is no longer wanted (its alert
  resolved, or its supply was archived) is `CANCELED`, **but only while its trigger is still
  ahead**. This is RM-03's custom rule, not the care-record rule. A passed one may already have
  been shown by the OS, so step 5 delivers it to the inbox. Never `SUPPRESSED` and never
  `suppressed_by_archive`: a supply has no restore.
- **Step 5's rules are unchanged:** on time if handed to the OS, delayed if at most 24 hours late,
  otherwise `SUPPRESSED`.
- **Code that assumes a care record or custom reminder** has to learn about `inventory_alert_id`.
  The builder check found each of these places:
  - `scheduleSourceRef`, used by `deliverDue`, returns null for an inventory schedule;
  - `retireObsolete`'s `careKinds` (every kind except `CUSTOM`) would sweep `INVENTORY` into the
    care-record query. Inventory needs its own branch, joining `inventory_alerts` and
    `inventory_items`;
  - `retireRows` suppresses and sets `suppressed_by_archive` whenever `archived_at` is set. The
    inventory branch must always cancel instead;
  - `snooze` reads `COALESCE(s.custom_reminder_id, s.care_record_id) AS source_id`, which is null
    here, so every supply snooze would be refused;
  - `checkSourceIn`'s kind and source-ID expressions, and its `WHERE` clause, admit only
    care-record and custom schedules.
- **`DEFAULT_ADAPTERS`** adds `inventorySource`.

### Same-owner link (migration `0018-inventory-reminder-link`)

0006 left `reminder_schedules.inventory_alert_id` without a foreign key, and adding one means
rebuilding the table. Follow 0015's precedent for `prescriptions.inventory_item_id` (the
`prescriptions_inventory_item_*` triggers):
`BEFORE INSERT` and `BEFORE UPDATE OF inventory_alert_id` triggers on `reminder_schedules`.
They `RAISE(ABORT, …)` when `inventory_alert_id` is set and no `inventory_alerts` row has that
`id` and the same `owner_id`. Cover them in `schema-0018.test.ts`. No other schema change.

- FN-02 note in the migration header: delete `reminder_schedules` (and their occurrences and
  handoffs) before `inventory_alerts`.

### Inbox (`src/data/inbox/inbox-repository.ts`, `types.ts`)

- **`InboxItem`:**
  - `kind` gains `'INVENTORY'`.
  - `petId` and `petName` become `string | null`. They are null for `INVENTORY` and never null
    for the other kinds.
  - `title` is the supply's name for `INVENTORY`.
  - New field `stockAlert: { type: 'LOW_STOCK' | 'EXPIRING' | 'EXPIRED'; itemId: string;
    expiresOn: string | null } | null`. It is set only for `INVENTORY`, and `expiresOn` is the
    batch's date for batch alerts. It lets `RM-04-APP` word the row ("running low", "a batch
    expires 20 Dec", "a batch has expired") and open the supply. No quantities: the app reads the
    supply.
  - `doneAt` stays null for `INVENTORY`.
- **Which items show** (`list`, `unreadCount`, `open`, `snooze`, `markDone`, `dismiss`):
  - Pet kinds keep their rule: delivered, and the pet isn't archived.
  - `INVENTORY` items are delivered, and the supply isn't archived. *(Our call: the same as an
    archived pet's items, which are hidden. The inbox follows active things, and the supply's
    history stays on the archived supply.)*
  - The pets join becomes a `LEFT JOIN`, with the archived check per kind. `probe` and
    `readOpenable` follow the same rule, so `open` marks a supply item read. Today's
    `pet_archived === 0` test would skip it.
- **`list({ petId })`** never returns `INVENTORY` items (owner's choice). Unfiltered `list` and
  `unreadCount` include them.
- **`snooze`:** the same rules, once its source-ID read includes `inventory_alert_id` (see Engine
  changes). The adapter lookup by `item.kind` finds `inventorySource`, which wants the key only
  while the alert is open. A resolved alert's item answers `CONFLICT` "This
  reminder is no longer available." No `expiresAt`, so no next-reminder limit.
- **`markDone`:** `INVENTORY` → `CONFLICT` with the item and "Record a use or restock from the
  supply." (`INVENTORY_DONE_MESSAGE`, exported). A reminder never changes stock.
- **`dismiss`:** unchanged; it works for `INVENTORY`.

### Opening (`checkSourceIn`, `SourceCheck`)

- `SourceCheck` gains `{ available: true; kind: 'INVENTORY'; itemId: string }`.
- Available when the occurrence is `PENDING` or `AVAILABLE` (the existing filter), its root key
  matches `inventory-alert:{alertId}` for the schedule's alert, the alert belongs to the owner, and
  its supply isn't archived. **The alert may have resolved:** opening a supply changes nothing,
  so it is still safe to show, as with visits. Otherwise `{ available: false }`, never saying why.
- A snooze follow-up opens its root's source, as now.

### Runner (`src/lib/reminder-runner.ts`)

- `WATCHED_TABLES` adds `inventory_items`. Every inventory write declares it (`WRITE_TABLES` in
  `inventory-repository.ts`), and the reconcile pass doesn't, so the pass never triggers itself.
- Do **not** watch `inventory_alerts`: the pass writes it.
- Expiry-driven alerts open in whichever pass runs first on or after their day. That is the
  midnight timer if the app is in the foreground, else the next app start or return to the
  foreground. Their reminders follow at the next delivery time (see the accepted limitation
  above). The runner needs no new timer.

### Docs and backlog

- `apps/mobile/AGENTS.md` ("Data layer"):
  - the inventory source and its key;
  - `InboxItem` with null pet fields and `stockAlert` for `INVENTORY`;
  - `SourceCheck` `INVENTORY`;
  - Mark done refused;
  - the runner watches `inventory_items`.
- `docs/design/erd-and-flows.md`: IN-04's row says delivery landed with RM-02-IN (0018 triggers).
- `docs/decisions.md`, 14 Dec 2026:
  - the household-item choice, amending RM-04's "items show pet" and its design's "needs no
    change";
  - the accepted expiry limitation, and IN-04 → Done with that note;
  - the calls below.
- `docs/backlog.csv`:
  - `RM-02-IN` → In Progress, then Done;
  - `IN-04` → Done when RM-02-IN is Done;
  - `RM-04-APP`'s scope includes supply items (no pet, "Open supply", no Mark done).

## Our calls

- The trigger is the delivery time on the alert's opening day, falling back to the next delivery
  time. Never null while the alert is open.
- A resolved or archived alert cancels its reminder only while the trigger is ahead. A passed one
  reaches the inbox (RM-03's custom rule).
- A delivered reminder stays in the inbox after its alert resolves, like a vaccine reminder after
  the vaccine is recorded. It is hidden once the supply is archived.
- Opening leads to the supply while it isn't archived, even if the alert resolved.
- Snooze works while the alert is open. Mark done is refused. Dismiss works.
- A same-owner trigger instead of a foreign key (no table rebuild).
- The kind is named `INVENTORY`, after the ERD's `inventory_alert_id`; app copy says "supply".

## Edge cases

- **Alert opens and resolves before the delivery time** (low at 20:00, restocked at 21:00): the
  pending reminder is canceled, and nothing reaches the inbox.
- **A low-stock episode resolves and a new one opens:** a new alert, so a new reminder. The old
  one stays in the inbox if it was delivered.
- **Expiring becomes expired:** the expiring alert resolves at the pass after midnight. Its
  reminder, if still pending, is canceled. The expired alert's reminder follows at the next
  delivery time.
- **Already-expired restock** (IN-02 `confirmExpired`): the expired alert opens with the write,
  and it reminds at the next delivery time.
- **Shared supply:** one alert, so one reminder, never one per pet.
- **Delivery time or zone change while pending:** the reminder moves. A delivered one is never
  repeated.
- **Owner not set up:** the pass does nothing (RM-02 step 1), and alerts wait.
- **App not opened on the warning day:** the expiring (or expired) alert opens at the next app
  open, and the reminder fires at the next delivery time after that (accepted limitation).
- **App closed for days, push off:** a missed trigger more than 24 hours late is `SUPPRESSED`
  (the spec's outage rule). The alert stays open and the supply still shows Low stock or
  expiring, but there is no second reminder.
- **Alerts already open before this ships** (development data): each reminds once, at the next
  delivery time.
- **Another owner's alert ID on a schedule:** refused by the 0018 trigger.

## Tests (written first)

- **RM-02 criterion 1:**
  - An open low-stock, expiring or expired alert creates one schedule and one `PENDING`
    occurrence at the right trigger:
    - opened before the delivery time: that day;
    - opened after it: the next day.
  - It becomes `AVAILABLE` once at its trigger, and repeated passes add nothing.
  - With push on, sync schedules it once.
- **RM-02 criterion 2:**
  - Restocking above the threshold, emptying the batch or archiving the supply before the trigger
    cancels the pending occurrence.
  - Expiring → expired swaps reminders.
  - A new episode gets a new reminder.
  - A delivery-time change moves a pending one and never repeats a delivered one.
- **RM-02 criterion 3:** no duplicate inbox item from repeated passes, or from a write plus a
  pass.
- **RM-02 criterion 4:** `checkSource` and `inbox.open` → available with `itemId` for an open or
  resolved alert of an active supply. Unavailable for an archived supply, a canceled occurrence,
  and unknown, malformed or other-owner IDs, with no details.
- **IN-04 criteria:**
  - one reminder per low-stock episode;
  - a batch added inside the lead window reminds at the next run;
  - a shared supply gets one reminder;
  - no stock change from any reminder action.
- **Inbox:**
  - `list` with and without `petId`;
  - `unreadCount` includes supply items;
  - `open` marks read;
  - `snooze` while open, and `CONFLICT` once resolved;
  - `markDone` → `CONFLICT` with `INVENTORY_DONE_MESSAGE`;
  - `dismiss`;
  - an archived supply hides its items;
  - an archived pet doesn't hide them.
- **Runner:** an inventory write triggers a run, and the pass's own write doesn't.
- **Schema (0018):** the trigger refuses a missing or other-owner alert and accepts the owner's
  own.

## Left to the builder

- Test file names and fixtures (`inventory-test-setup.ts` and `inbox-test-setup.ts` exist).
- Whether `retireObsolete` gets a third branch or a shared helper with the custom branch.
- How the inbox SQL is split per kind, as long as the visibility rules above hold.

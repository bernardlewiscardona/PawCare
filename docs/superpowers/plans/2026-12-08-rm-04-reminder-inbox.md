# RM-04 Reminder Inbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owners can list the reminders that fired, open their source, snooze one for 15 minutes,
mark a custom one Done and dismiss any, on the phone data layer, without any action changing care.

**Architecture:**
- Migration 0011 lets the change log accept `reminder_occurrence` and adds an inbox index.
- A snooze is a normal `PENDING` occurrence keyed `{rootKey}~snooze:{n}` and linked by
  `snoozed_from_id`. The reminder pass (`reminders/reconcile.ts`) keeps it while its root key is
  wanted, and delivers it with the root's expiry.
- A new `inbox` repository in `apps/mobile/src/data/inbox` holds `list`, `unreadCount`, `open`,
  `snooze`, `markDone`, `dismiss`.
- The reminder runner re-syncs the phone's notifications after an inbox write.

**Tech Stack:** TypeScript, SQLite (`expo-sqlite`; tests on the Node connection), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-08-rm-04-reminder-inbox-design.md`; story
`docs/spec/epics/RM.md` (RM-04).

## Global Constraints

- **Nothing in this plan changes care:** no write to `dose_logs`, `vaccine_due_items`,
  `prescriptions`, `care_records` or `custom_reminders` from the inbox.
- **Snooze:** exactly 15 minutes (`SNOOZE_MS = 15 * 60 * 1000`) after `deps.now()`.
- **Follow-up key:** `{rootKey}~snooze:{n}`; `n` = 1 for the root's follow-up, parent's `n` + 1
  after that. `rootKey(key)` strips everything from the first `~snooze:`.
- **Follow-up row:** same `schedule_id`, the schedule's **current** `schedule_version`,
  `dose_occurrence_id` copied from its parent, `snoozed_from_id` = parent ID, state `PENDING`.
- **Visible inbox item:** `state = 'AVAILABLE'`, `dismissed_at IS NULL`, pet not archived.
  `markDone`, `dismiss` and `snooze` act only on `AVAILABLE` rows of non-archived pets.
- **Order:** `available_at DESC, id DESC`. Paging via `parsePageQuery` / `badCursor` (default 20,
  max 100, cursor = last item's ID).
- **Not found:** `notFound()` (`'Not found'`, `details: null`) for malformed, unknown, another
  owner's, non-`AVAILABLE` or archived-pet IDs in `snooze`, `markDone`, `dismiss`. `open` never
  throws: it answers `{ item: null, source: { available: false } }`.
- **Copy** (all `conflict(message, currentItem)`):
  - `This reminder is already done.`
  - `This reminder is no longer available.`
  - `The next reminder is due before then, so this one can't be snoozed.`
  - `This reminder was already snoozed. Snooze the newer one instead.`
  - `This reminder can't be snoozed again.`
  - `Only your own reminders can be marked Done. Record this care from its own screen.`
- **change_log** (`entityType: 'reminder_occurrence'`, `entityVersion: 1`, field names only):
  - `reminder_occurrence.read`, `['readAt']`
  - `reminder_occurrence.snoozed` on the follow-up, `['snoozedFromId','triggerAt']`
  - `reminder_occurrence.done`, `['customDoneAt']`, or `['customDoneAt','readAt']` when it also
    marks read
  - `reminder_occurrence.dismissed`, `['dismissedAt']`, or `['dismissedAt','readAt']`
- **Write tables:** inbox writes declare `['reminder_occurrences', 'change_log']`; an `open` that
  runs the pass also declares the pass's tables
  (`reminder_schedules`, `notification_handoffs`, `dose_occurrences`).
- **A logged dose's reminder opens as available** (VC-03's decision); snooze refuses it.
- Each method is one transaction; a refusal writes nothing.

## Review Focus

1. Snoozing an item that fired under an older schedule version (e.g. the vaccine lead time changed
   after it fired): the follow-up must survive the next pass. Test in Task 4.
2. A chain of two snoozes: the second follow-up is `~snooze:2`, the root's expiry still applies,
   and Done on the second marks the whole chain. Tests in Tasks 2, 4 and 5.
3. The expiry boundary: a daily custom reminder whose next alert is exactly 15 minutes away is
   refused; one 16 minutes away is allowed. Test in Task 4.
4. A notification tapped before the pass ran: `open` on a `PENDING` row whose trigger passed, with
   a handoff, delivers it on time (`availableAt` = trigger) and marks it read. Test in Task 3.
5. Paging when several items share one `available_at` (delivered in the same pass): no item is
   repeated or skipped across pages. Test in Task 3.

---

### Task 1: Migration 0011 and follow-up keys

**Files:**
- Create: `apps/mobile/src/data/migrations/0011-reminder-inbox.ts`,
  `apps/mobile/src/data/migrations/schema-0011.test.ts`, `apps/mobile/src/data/reminders/keys.ts`,
  `apps/mobile/src/data/reminders/keys.test.ts`
- Modify: `apps/mobile/src/data/migrations/index.ts`, `apps/mobile/src/data/change-log.ts`,
  `apps/mobile/src/data/migrations/schema-0010.test.ts` (any hard-coded latest version →
  `LATEST_VERSION`)

**Interfaces:**
- Produces: `rootKey(key: string): string`, `followUpKey(parentKey: string): string`,
  `SNOOZE_MARK = '~snooze:'` in `reminders/keys.ts`; `ChangeEntry.entityType` gains
  `'reminder_occurrence'`.

- [ ] **Step 1: Write the failing tests**

`keys.test.ts`:
```ts
expect(rootKey('dose:0190…')).toBe('dose:0190…');
expect(rootKey('custom:ID:2026-12-08~snooze:2')).toBe('custom:ID:2026-12-08');
expect(followUpKey('vaccine-due:ID:2027-01-10')).toBe('vaccine-due:ID:2027-01-10~snooze:1');
expect(followUpKey('vaccine-due:ID:2027-01-10~snooze:1')).toBe('vaccine-due:ID:2027-01-10~snooze:2');
```
`schema-0011.test.ts` (follow `schema-0010.test.ts`):
- `it('accepts reminder_occurrence in the change log and keeps older rows')`: a change-log row
  written before migrating to 11 is still there; inserting `entity_type = 'reminder_occurrence'`
  succeeds; `'bogus'` fails the CHECK.
- `it('keeps the change log append-only')`: UPDATE and DELETE raise `change_log is append-only`.
- `it('adds the inbox index')`: `PRAGMA index_list(reminder_occurrences)` includes
  `reminder_occurrences_inbox` on `(owner_id, state, available_at, id)`.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/migrations/schema-0011.test.ts src/data/reminders/keys.test.ts`
Expected: FAIL (missing module / migration).

- [ ] **Step 3: Implement**

Migration 0011 `name: 'reminder-inbox'`: `change_log_v6` rebuild exactly like 0010's
`change_log_v5` with `'reminder_occurrence'` added, then
`CREATE INDEX reminder_occurrences_inbox ON reminder_occurrences (owner_id, state, available_at, id);`.
Register it in `MIGRATIONS`. Add the entity type to `ChangeEntry`.

- [ ] **Step 4: Run the mobile tests**

Run: `pnpm --filter mobile test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "RM-04: Accept inbox actions in the change log"`

---

### Task 2: Follow-ups in the reminder pass and `checkSource`

**Files:**
- Modify: `apps/mobile/src/data/reminders/reconcile.ts`,
  `apps/mobile/src/data/reminders/reminders-repository.ts`
- Create: `apps/mobile/src/data/reminders/follow-up.test.ts`

**Interfaces:**
- Consumes: `rootKey` (Task 1).
- Produces (used by Tasks 3–4):
  - `export const DEFAULT_ADAPTERS: readonly SourceAdapter[] = [vaccineSource, prescriptionSource, customSource]`
    in `reminders-repository.ts` (the existing default argument uses it).
  - `export async function sourceContext(c: SqlConnection, ownerId: string, now: Date): Promise<SourceContext | null>`
    in `reconcile.ts` (null before profile setup); `reconcile` uses it. `reconcile` itself is
    already exported and takes a connection, so `inbox.open` can run it inside its own write.

The tests insert follow-up rows with a local SQL helper (`insertFollowUp(parentId, triggerIso)`
copying `owner_id`, `schedule_id`, current `schedule_version`, `dose_occurrence_id`, key from
`followUpKey`), since `inbox.snooze` comes in Task 4. Set up sources the way
`custom-source.test.ts`, `prescription-source.test.ts` and `vaccine-source.test.ts` do.

- [ ] **Step 1: Write the failing tests** in `follow-up.test.ts`

- `it('keeps a follow-up while its root is wanted')`: custom one-off fires, follow-up at +15 min;
  reconcile at +5 min → follow-up still `PENDING`; reconcile at +16 min → `AVAILABLE` with
  `available_at` = +16 min.
- `it('cancels a follow-up when its custom reminder is disabled')`: `setEnabled(false)` then
  reconcile before the follow-up time → `CANCELED`.
- `it('cancels a follow-up when its dose is logged')`: dose reminder fired, follow-up pending,
  `doses.log` Taken, reconcile → `CANCELED`; no other `dose_logs` row.
- `it('cancels a follow-up when its vaccine due item is fulfilled')`.
- `it('suppresses a follow-up when the pet is archived')`: `SUPPRESSED`.
- `it('suppresses a dose follow-up that fires after the next dose is due')`: follow-up trigger at
  or after the next dose, reconcile after it → `SUPPRESSED`.
- `it('keeps a second follow-up in a chain')`: rows with `~snooze:1` (fired) and `~snooze:2`
  (pending) → the second stays `PENDING`, then becomes `AVAILABLE`.
- `it('never creates or re-creates follow-ups')`: after a canceled follow-up, further passes add
  nothing with `~snooze:` in its key.
- `it('opens a follow-up\'s source like its root')`: `reminders.checkSource(followUpId)` equals
  `checkSource(rootId)` for a custom, a dose and a vaccine reminder.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/reminders/follow-up.test.ts`
Expected: FAIL (follow-ups canceled as unwanted; `checkSource` unavailable).

- [ ] **Step 3: Implement**

- `retireRows`: test `wanted` with `sourceKey(source, rootKey(row.occurrence_key))`.
- `deliverDue`: look up `p.expiries` with `rootKey(row.occurrence_key)`.
- `checkSource`: match `VACCINE_KEY` / `DOSE_KEY` / `CUSTOM_KEY` against `rootKey(occ.occurrence_key)`.
- Extract `sourceContext` and export `DEFAULT_ADAPTERS`.

- [ ] **Step 4: Run the mobile tests**

Run: `pnpm --filter mobile test`
Expected: PASS, existing reconcile tests unchanged.

- [ ] **Step 5: Commit**

`git commit -m "RM-04: Keep, cancel and deliver snooze follow-ups in the reminder pass"`

---

### Task 3: Inbox list, unread count and open

**Files:**
- Create: `apps/mobile/src/data/inbox/inbox-repository.ts`,
  `apps/mobile/src/data/inbox/inbox-test-setup.ts` (test helper),
  `apps/mobile/src/data/inbox/inbox-list.test.ts`, `apps/mobile/src/data/inbox/inbox-open.test.ts`
- Modify: `apps/mobile/src/data/types.ts`, `apps/mobile/src/data/index.ts`,
  `apps/mobile/src/data/open.ts`, `apps/mobile/src/data/testing/test-data.ts`

**Interfaces:**
- Consumes: `DEFAULT_ADAPTERS`, `reconcile`, `checkSource` logic (Task 2), `isDelayed`.
- Produces (types in `types.ts`, exported from `index.ts`):
```ts
export interface InboxItem {
  id: string;
  kind: 'VACCINE' | 'PRESCRIPTION' | 'CUSTOM';
  petId: string;
  petName: string;
  title: string;          // vaccine_name, medication_name or custom title
  triggerAt: string;
  availableAt: string;
  delayed: boolean;
  readAt: string | null;
  doneAt: string | null;   // custom_done_at; always null for other kinds
  snoozedUntil: string | null; // trigger of this item's PENDING follow-up
  snoozedFromId: string | null;
}
export interface InboxPage { data: InboxItem[]; nextCursor: string | null }
export interface InboxOpenResult { item: InboxItem | null; source: SourceCheck }
export interface SnoozeResult { id: string; triggerAt: string }
export interface InboxRepository {
  list(query?: { petId?: string; limit?: number; cursor?: string }): Promise<InboxPage>;
  unreadCount(): Promise<number>;
  open(id: string): Promise<InboxOpenResult>;
  snooze(id: string): Promise<SnoozeResult>;
  markDone(id: string): Promise<InboxItem>;
  dismiss(id: string): Promise<void>;
}
export function createInboxRepository(
  db: Database, deps: DataDeps, ownerId: string,
  adapters?: readonly SourceAdapter[], // default DEFAULT_ADAPTERS
): InboxRepository;
```
  `snooze`, `markDone`, `dismiss` throw `Error('not implemented')` until Tasks 4–5.
  `PawCareData.inbox` in `open.ts`; `inbox` in `openTestData`.
- `inbox-test-setup.ts` exports `setupInbox()` returning the test data plus `pet` (Mochi), a
  clock-shifted `inboxAt(iso)` / `remindersAt(iso)`, and helpers to make a fired custom, vaccine
  and dose reminder. Owner zone Asia/Manila.
- `checkSource` stays the single source check: `open` calls the reminders repository's
  `checkSource` (or a shared function extracted from it) for the row.

- [ ] **Step 1: Write the failing tests**

`inbox-list.test.ts`:
- `it('lists fired reminders newest first with their pet, source and read state')`: a custom, a
  vaccine and a dose reminder fired at different times → order by `availableAt` desc; each item
  has `kind`, `petName: 'Mochi'`, `title` (custom title / vaccine name / medication name),
  `triggerAt`, `availableAt`, `delayed`, `readAt: null`, `doneAt: null`, `snoozedUntil: null`,
  `snoozedFromId: null`.
- `it('puts a delayed reminder at the top')`: delivered late → `delayed: true`, listed first.
- `it('leaves out pending, canceled, suppressed and dismissed reminders')`.
- `it('hides an archived pet\'s reminders and shows them again after a restore')` (use SQL on
  `pets.archived_at`, as the medical tests do).
- `it('filters by pet')` and the `petId` refusals match `customReminders.list`.
- `it('pages with a stable order when items share availableAt')`: 5 items from one pass, limit 2
  → 3 pages, every ID once, `nextCursor` null on the last.
- `it('rejects bad limits and cursors')`: `limit: 0 | 101 | 1.5` → `limit: ['Choose a page size of 1–100.']`;
  an unknown UUID cursor → `badCursor()`.
- `it('counts unread items the way the list shows them')`: count = listed items with
  `readAt === null`; excludes dismissed and archived pets.
- `it('shows another owner nothing')`: items of `addOtherOwnerPet`'s owner (inserted by SQL) are
  not listed or counted.

`inbox-open.test.ts`:
- `it('marks an item read once and returns its source')`: `source` equals
  `reminders.checkSource(id)`; `item.readAt` = now; a second open keeps the first `readAt`; one
  `reminder_occurrence.read` change-log row with fields `["readAt"]`.
- `it('delivers a tapped notification before the pass ran')` (Review Focus 4): a `PENDING` row
  past its trigger with a handoff → `item.availableAt` = trigger, `readAt` set, state `AVAILABLE`.
- `it('says unavailable without acting')`: voided vaccine, stopped prescription, disabled custom
  reminder → `source: { available: false }`, item read, source rows unchanged.
- `it('opens a logged dose as available')`: after `doses.log`, `source.available` is true with
  the `doseOccurrenceId`.
- `it('answers unavailable for unknown, malformed, another owner\'s or an archived pet\'s IDs')`:
  `{ item: null, source: { available: false } }`, nothing written.
- `it('never writes titles to the change log')`.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/inbox`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement `list`, `unreadCount`, `open`**

`snoozedUntil`: `LEFT JOIN reminder_occurrences f ON f.owner_id = o.owner_id AND f.snoozed_from_id = o.id AND f.state = 'PENDING'`.
Title: `CASE` over `custom_reminders.title`, `vaccinations.vaccine_name`,
`prescriptions.medication_name` joined through the schedule. `open` runs `reconcile` in its write
only when the row is `PENDING` with `trigger_at_utc <= now`.

- [ ] **Step 4: Run the mobile tests and typecheck**

Run: `pnpm --filter mobile test && pnpm --filter mobile typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "RM-04: List the reminder inbox and open a reminder"`

---

### Task 4: Snooze

**Files:**
- Modify: `apps/mobile/src/data/inbox/inbox-repository.ts`
- Create: `apps/mobile/src/data/inbox/inbox-snooze.test.ts`

**Interfaces:**
- Consumes: `followUpKey`, `rootKey` (Task 1); `sourceContext`, `DEFAULT_ADAPTERS` (Task 2);
  `setupInbox` (Task 3).
- Produces: `inbox.snooze(id): Promise<SnoozeResult>`.

Eligibility (design step 4): run the adapter whose `kind` matches the row, with
`sourceContext(c, ownerId, now)`, and find the desired item with the same source and
`occurrenceKey === rootKey(row.occurrence_key)`; the schedule must have `enabled = 1` and
`suppressed_by_archive = 0`. Step 5 compares that item's `expiresAt` with now + 15 minutes
(refused when `expiresAt <= followUpTrigger`).

- [ ] **Step 1: Write the failing tests**

- `it('schedules one follow-up 15 minutes later and marks the original read')`: result
  `triggerAt` = now + 15 min; the row has the original's `schedule_id`, current
  `schedule_version`, key `{key}~snooze:1`, `snoozed_from_id`; original `readAt` set;
  `list()` shows the original with `snoozedUntil` = that time; change log has
  `reminder_occurrence.snoozed` (on the follow-up, `["snoozedFromId","triggerAt"]`) and
  `reminder_occurrence.read`.
- `it('returns the same follow-up for repeated taps')`: second call → same `id`, one row.
- `it('refuses once the follow-up fired or was canceled')`: fired →
  `This reminder was already snoozed. Snooze the newer one instead.`; canceled (disable and
  re-enable the custom reminder, or bump the schedule) → `This reminder can't be snoozed again.`
- `it('snoozes a follow-up into a chain')`: the fired follow-up snoozes to `~snooze:2`.
- `it('keeps the follow-up of an item from an older schedule version')` (Review Focus 1): a daily
  custom reminder's alert for today fires; `customReminders.update` moves its time later (the
  future days' pending rows move, so the schedule version bumps; assert it did); snooze today's
  item → the follow-up has the new `schedule_version`; reconcile → follow-up `PENDING`, then
  `AVAILABLE` after its trigger.
- `it('refuses when the next reminder is due first')` (Review Focus 3): daily custom reminder,
  snooze 15 min before the next day's alert → refused with
  `The next reminder is due before then, so this one can't be snoozed.`; at 16 min → allowed.
  Same for a dose 10 minutes before the next dose.
- `it('refuses when the source no longer wants it')`: logged dose, disabled custom reminder,
  fulfilled vaccine due item → `This reminder is no longer available.`
- `it('refuses a done custom reminder')` → `This reminder is already done.` Set `custom_done_at`
  with SQL (`markDone` comes in Task 5).
- `it('is not found for pending, unknown, malformed, another owner\'s or an archived pet\'s IDs')`.
- `it('allows snoozing a dismissed item')`: dismissed via SQL; the follow-up is not dismissed.
- `it('never changes care')`: `dose_logs`, `vaccine_due_items`, `custom_reminders`,
  `prescriptions` snapshots unchanged.
- `it('writes nothing when refused')`: snapshot of `reminder_occurrences` and `change_log` equal.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/inbox/inbox-snooze.test.ts`
Expected: FAIL (`not implemented`).

- [ ] **Step 3: Implement `snooze`** in the refusal order of the design.

- [ ] **Step 4: Run the mobile tests**

Run: `pnpm --filter mobile test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "RM-04: Snooze a reminder for 15 minutes"`

---

### Task 5: Done and dismiss

**Files:**
- Modify: `apps/mobile/src/data/inbox/inbox-repository.ts`
- Create: `apps/mobile/src/data/inbox/inbox-done-dismiss.test.ts`

**Interfaces:**
- Consumes: `rootKey` (Task 1), `setupInbox` (Task 3), `snooze` (Task 4).
- Produces: `inbox.markDone(id): Promise<InboxItem>`, `inbox.dismiss(id): Promise<void>`.

Chain = rows with the same `schedule_id` and the same `rootKey(occurrence_key)`.

- [ ] **Step 1: Write the failing tests**

- `it('marks only that custom reminder occurrence done')`: daily reminder fired on two days;
  Done on day 1 → `doneAt` set and `readAt` set on day 1 only; the custom reminder's row and
  `version` unchanged; change log `reminder_occurrence.done`, `["customDoneAt","readAt"]`.
- `it('marks the whole snooze chain done and cancels a pending follow-up')`: root fired, snoozed,
  Done on the root → follow-up `CANCELED`; root fired, follow-up fired, Done on the follow-up →
  both have `doneAt` (Review Focus 2).
- `it('returns a done item unchanged')`: second Done → same item, no new change-log row.
- `it('refuses Done on vaccine and dose reminders')` →
  `Only your own reminders can be marked Done. Record this care from its own screen.`; no
  `dose_logs` or due-item change.
- `it('marks a reminder done even after its custom reminder was disabled')`.
- `it('dismisses any reminder without changing care')`: vaccine, dose and custom items →
  hidden from `list`, not counted, row kept with `dismissed_at`; care tables unchanged; change log
  `reminder_occurrence.dismissed`, `["dismissedAt","readAt"]` when unread, `["dismissedAt"]` when
  read.
- `it('dismisses twice without a second change')`.
- `it('leaves a pending follow-up when its original is dismissed')`.
- `it('is not found for pending, unknown, malformed, another owner\'s or an archived pet\'s IDs')`
  for both methods; nothing written.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter mobile exec vitest run src/data/inbox/inbox-done-dismiss.test.ts`
Expected: FAIL (`not implemented`).

- [ ] **Step 3: Implement `markDone` and `dismiss`**

- [ ] **Step 4: Run the mobile tests**

Run: `pnpm --filter mobile test`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "RM-04: Mark a custom reminder done and dismiss reminders"`

---

### Task 6: Runner, contract and records

**Files:**
- Modify: `apps/mobile/src/lib/reminder-runner.ts`, `apps/mobile/src/lib/reminder-runner.test.ts`,
  `apps/mobile/AGENTS.md`, `docs/decisions.md`, `docs/backlog.csv`

**Interfaces:**
- Consumes: the inbox write tables (Global Constraints).

- [ ] **Step 1: Write the failing runner tests**

- `it('runs after an inbox write')`: `s.emit('reminder_occurrences', 'change_log')` → one more run.
- `it('does not run again for its own reconcile write')`:
  `s.emit('reminder_schedules', 'reminder_occurrences', 'notification_handoffs', 'dose_occurrences')`
  → no extra run.
- Update `'runs for a watched table and ignores others'`: it emits `reminder_occurrences` alone and
  expects a run now; use another unwatched table (e.g. `medical_events`) for the "ignores" half.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter mobile exec vitest run src/lib/reminder-runner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

The subscription runs when a watched table changed, or when the set has `reminder_occurrences`
and not `reminder_schedules`.

- [ ] **Step 4: Docs**

- `apps/mobile/AGENTS.md`: an `inbox` section with the contract from the design's "Contract for
  the screens" (watch `reminder_occurrences`, `pets`, `custom_reminders`, re-read on focus; badge =
  `unreadCount()`, the app-icon badge is RM-04-APP's; `open` before showing a source; Done only for
  `CUSTOM`; `snoozedUntil`, `delayed`; a logged dose opens as available but snooze refuses it).
- `docs/decisions.md`: a `2026-12-08 — Reminder inbox (RM-04)` entry with the six owner decisions,
  approach A, and "one phone, no sync: actions from several devices return with AUTH-01".
- `docs/backlog.csv`: RM-03 → `Done`; RM-04 → `In Review`; add
  `RM-04-AP,Appointment snooze limit and actions in the reminder inbox,Task,RM,High,Proposed,RM-04 RM-02-AP,docs/spec/epics/RM.md`
  and
  `RM-04-APP,Reminder inbox screen and badge on the phone data layer,Task,RM,High,Proposed,RM-04 LOCAL-01,docs/spec/epics/RM.md`.

- [ ] **Step 5: Full check**

Run: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm test`
Expected: PASS. (`pnpm test:e2e` needs PostgreSQL; CI runs it. The API is untouched.)

- [ ] **Step 6: Commit**

`git commit -m "RM-04: Re-sync notifications after inbox actions and document the inbox"`

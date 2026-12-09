# RM-04 — Reminder inbox

Date: 8 Dec 2026 · Status: approved 8 Dec 2026 · Ticket: RM-04 · Branch: `RM-04-reminder-inbox` · Spec:
`docs/spec/epics/RM.md` (RM-04), `docs/design/erd-and-flows.md` (REMINDER_OCCURRENCES, reminder
constraints, flow 10), RM-02 design (`2026-12-04-rm-02-source-reminders-design.md`), RM-03 design
(`2026-12-08-rm-03-custom-reminders-design.md`), `docs/decisions.md` (5 Dec: inbox items already
shown are left for RM-04)

## Intent

Notifications get missed: the phone was off, the owner swiped one away, permission is denied. The
inbox is where every reminder that fired can still be found and followed up. From it the owner
opens the reminder's source (to log the dose, record the vaccine, look at the custom reminder),
snoozes it for 15 minutes, marks a custom reminder Done, or dismisses it. None of these touches
care: a reminder never logs a dose, fulfils a due item or completes anything but itself.

## Goals

- A new repository `data.inbox`: `list`, `unreadCount`, `open`, `snooze`, `markDone`, `dismiss`.
- Snooze makes one follow-up reminder, 15 minutes later, that the reminder pass keeps, cancels
  and delivers like any other reminder, so the phone notifies it with no new notification code.
- Migration 0011: the change log accepts `reminder_occurrence`, plus an index for the inbox order.
- The reminder runner re-syncs the phone's notifications after an inbox write.
- Backlog: RM-03 → Done (merged 8 Dec), RM-04 → In Review at the end; new `RM-04-AP` and
  `RM-04-APP`.

## Non-goals

- Appointment reminders: the snooze limit "not after the appointment starts" and routing to the
  appointment. They need RM-02-AP; tracked as **RM-04-AP** (deps `RM-04 RM-02-AP`).
- Inventory alerts in the inbox (RM-02-IN brings the source; the inbox needs no change for it).
- Screens: the inbox list, badge, snooze/Done/dismiss buttons and unavailable state (**RM-04-APP**),
  and routing a notification tap to `inbox.open` (RM-02-APP, already in the backlog).
- Notification action buttons ("Snooze" on the notification itself).
- Several devices: release 1 has one phone and no sync, so "actions from multiple devices" can't
  happen yet. Recorded as a decision; it returns with AUTH-01.
- Undo of Done or dismiss, "mark all read", deleting inbox items.

## Anti-goals

- An inbox action that changes care: logging a dose, fulfilling a due item, stopping a
  prescription. Done exists only for custom reminders.
- A snooze that rings after the source stopped wanting it (dose logged, vaccine recorded, reminder
  disabled, pet archived) or after the next dose / next daily alert is due.
- Two places deciding whether a reminder is still eligible: the follow-up uses the reminder
  pass's own rules (see Approaches).
- Health text in logs or the change log. The inbox returns titles to the screen only.

## Approaches

The owner picked **A** on 8 Dec 2026.

- **A. A follow-up is a normal reminder row, kept by the reminder pass (chosen).** Snooze inserts
  one `PENDING` occurrence in the same schedule, linked by `snoozed_from_id`. The pass keeps it
  while the original's key is still wanted by a live schedule, cancels it when not, and delivers
  it with the original's expiry and the 24-hour rule. The runner already hands every `PENDING`
  row to the OS. Cost: changes to `retireObsolete`, `deliverDue` and `checkSource`.
- **B. The snooze writes and checks its follow-up itself; the pass leaves follow-ups alone.**
  Less change to `reconcile.ts`, but a second eligibility rule that every future source has to
  keep in step, and a follow-up for a logged dose would ring until it is checked.
- **C. Re-arm the original ("snoozed until" on the same row).** Ruled out: an `AVAILABLE` row
  would go back to `PENDING` (the pass treats shown reminders as done for good), it breaks the
  ERD's `snoozed_from_id` chain, and the upload would stop being a copy.

## Decisions the owner made (8 Dec 2026)

1. After a snooze the original **stays in the inbox**, marked read, showing "Snoozed until hh:mm"
   (derived from its follow-up while that is pending). The follow-up arrives as a new item.
2. **Every item can be dismissed**; custom items can also be marked **Done**.
3. **Archived pets' items are hidden** from the list and the unread count. Opening one (an old
   notification) gives the unavailable result.
4. **Read, dismiss, Done and snooze are logged** in the change log, field names only.
5. **The list does not check each source.** Opening checks it (unavailable state); snooze
   re-checks and refuses. Done does not re-check: marking a reminder you already got as done is
   always allowed.
6. **Appointments are split** into RM-04-AP.

## Design

### Storage (migration 0011)

No new table: `reminder_occurrences` (0006) already has `read_at`, `dismissed_at`,
`custom_done_at`, `snoozed_from_id` with `UNIQUE (owner_id, snoozed_from_id)` and the self
foreign key.

- Rebuild the change log as `change_log_v6` (same pattern as 0010), adding `'reminder_occurrence'`
  to the `entity_type` CHECK. Update `ChangeEntry.entityType` and `schema-0010.test.ts` (check
  against `LATEST_VERSION`, as 0009's test was changed in RM-03).
- `CREATE INDEX reminder_occurrences_inbox ON reminder_occurrences (owner_id, state, available_at, id)`.
- No new CHECKs on `reminder_occurrences` (that would need a table rebuild). The repository
  enforces: flags only on `AVAILABLE` rows, `custom_done_at` only on custom schedules.

### Follow-up keys

A follow-up's `occurrence_key` is `{rootKey}~snooze:{n}`, where `rootKey` is the key of the first
reminder in the chain and `n` is 1 for its follow-up, 2 for the follow-up's follow-up, and so on.
One shared helper, `rootKey(key)`, strips the suffix; the pass, `checkSource` and the inbox all use
it. The key is unique per schedule version because a reminder has at most one follow-up (the
unique `snoozed_from_id`) and a shown root key is never created again (RM-02's done set).

The follow-up is inserted with the schedule's **current** `schedule_version`, `trigger_at_utc` =
now + 15 minutes, `dose_occurrence_id` copied from the reminder it follows.

### Reminder pass changes (`reconcile.ts`)

- **Step 4 (`retireObsolete`)**: a pending follow-up counts as wanted when
  `sourceKey(source, rootKey(key))` is in `wanted`. So it is canceled when its root is no longer
  wanted: dose logged or invalidated, prescription stopped or voided, vaccine due item fulfilled
  or record voided, custom reminder disabled, edited off that date or past its window, pet
  archived (suppressed, as for any pending row). Custom follow-ups keep RM-03's rule: only rows
  whose trigger is still ahead are retired; a passed one goes to step 5.
- **Step 3 (timing change)**: A new schedule version carries pending follow-ups whose root is
  still wanted into the new version; other pending rows of older versions are canceled as before.
- **Step 5 (`deliverDue`)**: the expiry lookup uses `rootKey(row.occurrence_key)`, so a follow-up
  of a dose reminder is suppressed once the next dose is due, and of a daily custom reminder once
  the next day's alert is due. The 24-hour and handoff rules apply unchanged.
- The pass never creates follow-ups and never re-creates one it canceled.

### `checkSource`

Strips the follow-up suffix before matching `VACCINE_KEY`, `DOSE_KEY` and `CUSTOM_KEY`, so a
follow-up opens the same source as its root.

### Inbox reads

```ts
interface InboxItem {
  id: string;
  kind: 'VACCINE' | 'PRESCRIPTION' | 'CUSTOM';
  petId: string;
  petName: string;
  /** Vaccine name, medication name or custom reminder title. */
  title: string;
  /** ISO UTC: when it was due to alert. */
  triggerAt: string;
  /** ISO UTC: when it reached the inbox. */
  availableAt: string;
  /** RM-02's `isDelayed(triggerAt, availableAt)`. */
  delayed: boolean;
  readAt: string | null;
  /** CUSTOM only; null otherwise. */
  doneAt: string | null;
  /** The pending follow-up's trigger; null when there is none or it already fired. */
  snoozedUntil: string | null;
  /** Set on a follow-up: the item it follows. */
  snoozedFromId: string | null;
}
interface InboxPage { data: InboxItem[]; nextCursor: string | null }
```

- **`list({ petId?, limit?, cursor? })`**: `AVAILABLE`, not dismissed, pet not archived; newest
  first by `available_at DESC, id DESC` (when it reached the inbox, so a delayed item shows at the
  top). Paging: default 20, max 100, cursor = last item's ID via `parsePageQuery`/`badCursor`.
  `petId` behaves as in `customReminders.list` (unknown, another owner's or archived → the same
  answer that list gives). Done items stay listed with `doneAt`.
- **`unreadCount()`**: the same filter as `list` plus `read_at IS NULL`. RM-04 only exposes the
  number; showing it (the in-app badge and the app-icon badge, which nothing sets today:
  `notification-sync-expo.ts` has `shouldSetBadge: false`) is RM-04-APP.
- The list does not check whether each source is still available (decision 5).

### `open(id)`

Returns `{ item: InboxItem | null; source: SourceCheck }`. Never throws for a bad or unknown ID:
the answer is `{ item: null, source: { available: false } }`, the same for another owner's ID.

In one write:
1. If the row is `PENDING` and its trigger has passed (a notification tapped before the pass ran),
   run the reminder pass first, so the row is delivered or suppressed.
2. If the row is `AVAILABLE` and its pet is not archived: set `read_at` if it is null (log
   `reminder_occurrence.read`, fields `["readAt"]`), and return the item.
3. `source` is `checkSource` for the row (archived pet, voided or stopped record, invalidated dose,
   fulfilled due item, disabled custom reminder → `{ available: false }`). Opening never performs
   the source's action.

A **logged dose stays available**, as VC-03 decided (`2026-12-05-vc-03-log-dose-stop-design.md`):
opening its reminder shows the dose with its current state, so the owner can still correct the log.
Snooze refuses that same item ("no longer available"), because the pass no longer wants a reminder
for a logged dose. The screens' contract says so.

A second open of the same item keeps the first `read_at` and logs nothing: this is how the inbox
deduplicates a notification tap and an inbox tap on the same reminder.

### `snooze(id)`

Returns the follow-up: `{ id: string; triggerAt: string }`.

Refusals, in order, each writing nothing:
1. Bad, unknown, another owner's, not `AVAILABLE`, or archived pet → `NOT_FOUND`.
2. Already has a follow-up (a reminder has at most one, by the unique `snoozed_from_id`):
   - still `PENDING` → return it: repeated taps make one follow-up;
   - already fired (`AVAILABLE`) → `CONFLICT`, "This reminder was already snoozed. Snooze the
     newer one instead." (the follow-up is its own inbox item and can be snoozed);
   - canceled or suppressed by the pass → `CONFLICT`, "This reminder can't be snoozed again."
3. A custom item already Done → `CONFLICT`, "This reminder is already done."
4. The source no longer wants the root key: run the adapter for the row's kind (same
   `SourceContext` the pass builds) and look for `rootKey` in what it returns. Missing, or its
   schedule is disabled or suppressed → `CONFLICT`, "This reminder is no longer available."
5. The root's `expiresAt` is at or before now + 15 minutes → `CONFLICT`, "The next reminder is due
   before then, so this one can't be snoozed."

Then insert the follow-up, set the original's `read_at` if null, and log
`reminder_occurrence.snoozed` on the **follow-up** with fields `["snoozedFromId", "triggerAt"]`
(plus `reminder_occurrence.read` on the original if it was unread).

Snoozing a dismissed item is allowed (it's the owner's explicit action); the follow-up is a new
item and is not dismissed.

### `markDone(id)`

For custom items only. Returns the updated `InboxItem`.

1. Bad, unknown, another owner's, not `AVAILABLE`, archived pet → `NOT_FOUND`.
2. Not a custom item → `CONFLICT`, "Only your own reminders can be marked Done. Record this care
   from its own screen."
3. Already done → return the item unchanged, log nothing.
4. Otherwise, for every row in the item's chain (same schedule, same root key): set
   `custom_done_at` (and `read_at` if null) on the `AVAILABLE` ones, and cancel a `PENDING` one.
   Log `reminder_occurrence.done` per updated row, fields `["customDoneAt"]` (plus `"readAt"` when
   set). Other days of a daily reminder and the custom reminder itself are not touched.

Done does not re-check the custom reminder: marking a reminder you already got as done is fine
even if the reminder has since been disabled.

### `dismiss(id)`

Every kind. Returns nothing.

1. Bad, unknown, another owner's, not `AVAILABLE`, archived pet → `NOT_FOUND`.
2. Already dismissed → no change.
3. Otherwise set `dismissed_at` (and `read_at` if null); log `reminder_occurrence.dismissed`,
   fields `["dismissedAt"]` (plus `"readAt"`). A pending follow-up is left alone: the owner asked
   for it. Care status is never touched.

### Change log

`entityType: 'reminder_occurrence'`, `entityId` = the occurrence, `entityVersion: 1` (occurrences
have no version column; each flag is set at most once). Field names only, never titles.

### Runner

Inbox writes declare `['reminder_occurrences', 'change_log']`. The runner re-runs when a change
set contains `reminder_occurrences` but not `reminder_schedules` (the pass always declares
`reminder_schedules`, so its own writes don't loop). A snooze's follow-up is then handed to the OS
through `reminders.upcoming`, and a cancelled one is withdrawn, by the existing sync.

### Contract for the screens (`apps/mobile/AGENTS.md`)

- Watch `reminder_occurrences`, `pets`, `custom_reminders` and re-read on focus.
- Badge = `inbox.unreadCount()`; the app-icon badge is RM-04-APP's.
- `open` before showing a source; on `{ available: false }` show the unavailable state with no
  action. The medication action is VC-03's `doses.log` with `doseOccurrenceId`; the vaccine
  action is VC-04; custom → the custom reminder.
- A logged dose's reminder opens as available (the dose with its log), but snooze refuses it;
  show the snooze refusal's message.
- Show Done only for `kind: 'CUSTOM'`; "Snoozed until" from `snoozedUntil`; "Delayed" from
  `delayed`.

### Edge cases from the story

| Edge case | Handling |
| --- | --- |
| Repeated snooze taps | The unique `snoozed_from_id`: the second tap returns the first follow-up |
| Device clock wrong | The phone is the only clock (no server in release 1); all checks use `deps.now()`. A clock change can't create a second follow-up |
| Unread badge mismatch | One query for list and count; open, snooze, Done and dismiss all mark read |
| Actions from several devices | Not possible in release 1 (one phone, no sync); decision recorded |
| Push-triggered opens | `open` by occurrence ID is idempotent; a pending passed row is delivered first |

## Calls Claude made (check these)

- Inbox order is `available_at DESC` (when it reached the inbox), not trigger time, so a delayed
  item doesn't hide below older ones. The item still shows its trigger time.
- Snooze, Done and dismiss also mark the item read.
- Done applies to the whole snooze chain of that one reminder and cancels its pending follow-up.
- Dismiss leaves a pending follow-up in place; snoozing a dismissed item is allowed.
- A snooze is refused once the source no longer wants the reminder. With the 14-day lookback of
  doses and custom reminders, that includes a one-off custom reminder that fired more than 14
  days ago.
- `open` returns `{ available: false }` instead of `NOT_FOUND` for unknown IDs, because a
  notification can outlive its row; snooze, Done and dismiss answer `NOT_FOUND`.
- `entityVersion: 1` for occurrence change-log rows.
- Snoozing an item whose follow-up already fired or was canceled is refused with a message (only
  a still-pending follow-up is returned again).
- The app-icon badge belongs to RM-04-APP; RM-04 exposes `unreadCount()` only.
- A logged dose's reminder stays available on open (VC-03's decision), while snooze refuses it.

## Left to the builder

- How the inbox runs a single adapter for the snooze check (export a helper from `reconcile.ts` or
  call the adapter directly with the same context).
- Query shapes, and whether `rootKey` lives in `source.ts` or a small `keys.ts`.
- Test file layout (one file per method, as RM-03 did).

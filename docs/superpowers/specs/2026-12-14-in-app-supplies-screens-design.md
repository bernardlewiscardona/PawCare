# IN-01-APP to IN-04-APP — Supplies screens on the phone data layer

Date: 14 Dec 2026 · Status: approved 14 Dec 2026 · Tickets: IN-01-APP, IN-02-APP, IN-03-APP, IN-04-APP · Branch:
`IN-04-APP-supplies-screens` · Spec: `docs/spec/epics/IN.md` (IN-01 to IN-04),
`docs/spec/00-overview.md` (shared requirements). Builds on the IN-01, IN-02, IN-03, IN-03-RX,
IN-04 and RM-02-IN designs (`docs/superpowers/specs/2026-12-1*-in-0*-*.md`,
`2026-12-14-rm-02-in-inventory-alert-reminders-design.md`) and the `inventory` contract in
`apps/mobile/AGENTS.md`.

## Intent

The Supplies data layer is finished: IN-01 to IN-04 and the supply reminders (RM-02-IN) are on
`main`. The Supplies screens still read the in-memory demo store (`src/lib/store.tsx`), so nothing
an owner records there is saved, encrypted or reminded about. This work moves the whole Supplies
area (the list, the add and edit form, the supply page and its sheets) onto `src/data`, so a
supply entered on the phone is real.

This is the first screen work on the phone data layer. No screen under `src/app` uses `useData`
or `useLiveQuery` yet, so the patterns chosen here (reading, re-reading, showing errors, disabling
a submit) are the ones later `-APP` tasks copy.

## Decided by the owner

- **14 Dec 2026:** do IN-01-APP, IN-02-APP, IN-03-APP and IN-04-APP together on one branch, so the
  three Supplies screens move at once and no screen reads two sources. Rejected: one task per
  branch in order (the screens in between would mix real and demo data).
- **14 Dec 2026:** pets come from the phone database. Until pet registration moves over
  (PF-02-APP), the database holds no pets, so the pet chips, pet pickers and pet names hide
  themselves and every supply shows as household. They appear with no further change once pets
  exist. Rejected: pulling PF-02-APP into this branch.
- **14 Dec 2026:** the approach (A below) and the calls marked "our call", as proposed.
- **14 Dec 2026 (after the builder check):** the dose sheet's "Record stock use too?" step is
  hidden until the prescription screens move to the phone database. It wrote to demo supplies,
  which the Supplies tab no longer shows. Rejected: keeping it on demo data as an accepted gap.
- **14 Dec 2026 (after the builder check):** `get` can also return emptied batches, so Adjust can
  correct a supply at 0 upward (IN-03's design corrects a wrong opening "with an adjustment").
  Rejected: leaving Restock as the only way up.

## Goals, non-goals, anti-goals

- Goals:
  - Every Supplies action the demo screens offer works on `src/data`: add, edit, list, filter by
    pet, restock, use, dispose, adjust, reverse, archive, and the activity list.
  - IN-04 on screen: the low-stock threshold and expiry lead on the form (add and edit), Low
    stock, Expiring and Expired shown on the list and the supply page, and Archive.
  - The screens re-read after every write (theirs or the reminder pass's), at the owner's local
    midnight and when the app comes back to the front, so an expiry shows on the day it happens.
  - Each screen has a loading, empty, error-with-retry and not-found state.
- Non-goals:
  - Pet registration, the owner profile and time zone (PF-01-APP, PF-02-APP). The owner's zone
    stays `UTC` until profile setup moves, so a batch expires at UTC midnight for now.
  - The inbox (RM-04-APP), the supply picker on the prescription form (IN-03-RX-APP), account
    deletion (FN-02): these keep their demo data.
  - Search on the Supplies list (the demo's search button says it "arrives with the inventory
    API"; it stays a placeholder).
  - Component-rendering tests (a separate tooling decision; see Approaches).
  - Any change to `apps/api`.
- Anti-goals (a failure even if it works):
  - A screen that shows real and demo supplies together, or writes to one and reads the other.
  - Quantity or expiry rules re-implemented in the screens so they can disagree with the data
    layer. The screens send what was typed and show the data layer's answer.
  - Status shown by colour alone, or a reminder or dose log that changes stock.
  - A double tap that records a use or restock twice (writes on the phone have no request IDs).

## Constraints

- Screens import only from `@/data`. Writes go through the `inventory` repository; reads through
  `useLiveQuery` with the tables the contract names: `['inventory_items', 'inventory_pets',
  'stock_batches', 'stock_transactions', 'stock_entries', 'pets', 'owners', 'care_records',
  'prescriptions']`.
- Quantities are sent as the decimal text the owner typed; the data layer checks them exactly and
  answers with field errors or `CONFLICT` with the refreshed item in `details.current`.
- UI from the existing kit and tokens (`src/components/ui`, `src/theme/tokens.ts`); the demo
  screens already follow Figma `60 Supplies` (list Default/Filtered/Empty; Item form
  Empty/Filled/Error/Success; Item detail Default/Low stock/Archived; Restock, Use, Dispose or
  adjust, Reverse, Archive item). Keep their layout and copy where the data allows.
- Every stack route needs an entry in `SCREEN_TRANSITIONS`; forms use `useDiscardGuard`.
- Accessibility: Low stock, Expiring and Expired are text badges (`StatusBadge`), never colour
  alone; every control keeps its label.
- Tests: Vitest in node (`src/**/*.test.ts`); there is no component renderer.
- Commits `<TICKET-ID>: <description>`, no Claude attribution.

## Approaches

- **A. Screens read `src/data` directly; the logic lives in plain helpers tested with Vitest
  (chosen).** The screens call `useLiveQuery` and the repository. Everything that can be wrong
  without looking at the screen — form text to request, data errors to field messages, which
  badge and banner to show, display text for units, quantities and activity entries, the date
  tick — moves to small modules in `src/lib/supplies/`, tested against the real data layer
  (`src/data/testing`) where it reads or writes. The screens themselves are checked by typecheck,
  lint, the bundle build and a look on the phone. Fits the repo's single test runner.
- **B. Also add component tests (React Native Testing Library on jest-expo).** Would test taps
  and rendering, but adds a second runner and dependencies, and sets tooling for every later
  `-APP` task. `vitest.config.ts` says component tests come "later": its own ticket.
- **C. A shared supplies hook layer (`useSupplies`, `useSupply`, …) used by every screen.** Tidier
  on paper, one more layer than three screens need. A builds the one hook that is shared (the
  date tick) and leaves the rest inline.

## The design

### Shared helpers (`src/lib/supplies/`)

- **Labels** (`labels.ts`): category labels Food, Medication, Supplement, Supply
  (`FOOD`…`SUPPLY`) and their illustrations (food-bag, pill-bottle, vial, box); unit labels with
  plurals for display (`3 tablets`, `1 piece`, `500 g`, `250 ml`) and for the unit picker
  (Pieces, Tablets, Capsules, Sachets, Grams (g), Millilitres (ml)). Replaces the demo's
  Grooming, Other, g, kg and ml.
- **Form** (`supply-form.ts`): form state to `CreateInventoryItemInput` / `UpdateInventoryItemInput`
  (trimmed name; typed threshold text sent as is; an empty threshold is `null` on edit and left
  out on add; lead 7 or 30), and an item back to form state for edit.
- **Errors** (`data-errors.ts`): a `DataError` to what a screen shows: `VALIDATION_FAILED` field
  messages keyed by the screen's fields (the data layer's field names, mapped where a screen
  names a field differently), `CONFLICT` with its message and `details.current`, `NOT_FOUND`, and
  anything else as one generic "Something went wrong. Try again." No error text echoes values.
- **Status** (`supply-status.ts`): for an item, its list badge, by the demo's precedence: Low
  stock (`lowStock`), then Expired (`physicalQuantity > usableQuantity`), then Expiring (the new
  item-level `expiresSoon`, below); for a batch, Expired, Expiring (`expiresSoon`), Unknown
  expiry or Usable; the supply page's banners (no stock yet, low stock, one per expired batch).
- **Activity** (`activity.ts`): an entry to its row: type label (Opening, Restock, Use, Disposed,
  Adjusted, Reversed), signed quantity in the unit, recorded time in the owner's zone, the batch
  labels or the reason, and whether it can be reversed (not `OPENING` or `REVERSE`, not already
  reversed: tapping a reversed one shows "This entry was already reversed.").
- **Date tick** (`use-owner-day.ts`): a hook returning a key that changes at the owner's next
  local midnight (`nextLocalMidnight` from `@pawcare/core`, zone from `owner.get()`) and whenever
  the app returns to the front (`AppState`). Screens add it to `useLiveQuery`'s deps so expiry
  status is re-read without a write.

### Data-layer additions

#### `expiresSoon` on items (our call)

The list needs an Expiring badge, but `list` items carry no batches. `InventoryItem` gains
`expiresSoon: boolean`: some batch with stock left is dated, not expired, and within the supply's
lead (the same rule as `StockBatch.expiresSoon`), always false when archived. Computed in
`SELECT_ITEM` beside `usable_milli`, so `list`, `get` and every write's result carry it. Tested in
`src/data/inventory` like the other derived fields, and added to the contract in `AGENTS.md`.
Rejected: a `get` per row (one read per supply on every re-read) and reading `inventory_alerts`
(they open only at the reminder pass, so the badge would lag the batch).

#### Emptied batches on `get` (owner's decision)

`get(id, { includeEmptyBatches: true })` also returns batches at 0, in the same order
(earliest expiry first, unknown last, then created, then ID), with `remainingQuantity: 0` and
their usual `status` and `expiresSoon` (false when empty, like the item flag). Without the option
`get` is unchanged. Only the Adjust sheet asks for them; the page, Use and Dispose use batches
with stock. Tested in `src/data/inventory` and added to the contract in `AGENTS.md`.

### Supplies list (`app/(tabs)/supplies.tsx`)

- Reads every page of `inventory.list({ petId, limit: 100 })` in one live read (households hold
  tens of supplies; our call) and the active pets from `pets` for the chips.
- Pet chips (All pets + each active pet) only when at least one active pet exists; a supply's
  subtitle is `Category · pet names` or `Category · Household`.
- The low-stock banner shows the first low supply by list order, unfiltered only, with Restock
  opening that supply's restock sheet (as now).
- Each row: name, subtitle, illustration by category, usable quantity, and its badge.
- States: loading (`Skeleton` rows), empty (the demo's EmptyState and copy), empty under a pet
  filter ("No supplies for {pet} yet."), error (a Banner with Try again, which re-runs the read).

### Add and edit form (`app/supplies/new.tsx`, new `app/supplies/[id]/edit.tsx`)

- One form component (`components/supply-form.tsx`) used by both routes; the demo screen's
  layout, with Category chips and the unit picker from the labels helper.
- **Edit is our call**: IN-01 says name, category and pet links may change, and IN-04's settings
  must be changeable after adding, but Figma has no edit frame. The edit screen is the same form
  titled "Edit item", with the unit shown read-only ("Locked after the first stock change.") and
  `version` sent from the loaded item.
- "Used by" lists active pets, plus on edit any archived pet already linked (shown and
  removable, never addable); hidden when there are none.
- Low-stock alert at (optional), in the chosen unit; Warn before expiry 7 or 30 days, **default 7**
  (the data layer's default; the demo form defaulted to 30).
- Save: disabled while the call is in flight; field errors from the data layer under their
  fields, input kept. Edit with a stale version: a Banner "This supply changed since you opened
  it. Review it and save again." and the form keeps the owner's input, with the new `version`
  taken from `details.current` so the next Save is checked against what they reviewed.
  `NOT_FOUND` on edit (archived or gone): leave to the supply page, which shows its state.
- After saving: toast "Item added" / "Changes saved", then `guard.leave` to the supply page.

### Supply page (`app/supplies/[id].tsx` moves to `app/supplies/[id]/index.tsx`)

- Reads `inventory.get(id)` and the first page of `inventory.activity` live; "Show more" loads the
  next 20 activity entries and keeps them through re-reads (the live read fetches pages 1…n).
- Header More actions opens a menu sheet with Edit item and Archive item (the prescription page's
  pattern); none on an archived supply.
- Hero, stat pills (Physical, Usable, Alert at), banners and the action buttons as in the demo,
  driven by the helpers. Use is disabled at zero usable stock and Dispose when no batch has
  stock; Adjust stays enabled (every supply has its opening batch). Batches list `get`'s batches with their status badge and date.
- Archived: read-only, Banner "Archived on {date}", no actions, activity still readable.
- States: loading, not found (`NotFound title="Supply"`, also for another owner's or unknown ID),
  error with Try again.
- The `?sheet=restock` parameter keeps opening Restock (the list's banner uses it).

### Sheets (on the supply page)

All sheets disable their submit while the call runs, keep input on any error, close and toast on
success (the demo's toasts), and show `CONFLICT` messages from the data layer as a Banner inside
the sheet, with the balances from `details.current` (the page re-reads anyway).

- **Restock**: quantity, batch label (optional), expiry date (optional, `DateSheet`, given
  today's date in the owner's zone: our call, since `DateSheet` otherwise takes the demo store's
  fixed `DEMO_NOW`). The data
  layer's field error on `expiresOn` for a passed date shows the demo's "This batch is already
  expired" warning and changes the button to "Add expired stock", which resends with
  `confirmExpired: true`.
- **Record use**: quantity; batch (default "Earliest expiry first", or one usable batch);
  For (the item's non-archived linked pets; hidden when none); Prescription (optional; `get`'s
  `prescriptions`, hidden when none; sent without `petId`).
- **Dispose or adjust**: Dispose picks one batch with stock (expired included); Adjust picks any
  batch, emptied ones included (read with `includeEmptyBatches`, shown with "0 left"); quantity
  or signed change; reason (1–500 characters, required).
- **Reverse**: confirms one entry from activity; `REVERSAL_BLOCKED_MESSAGE` shows with an "Adjust
  instead" button that opens Adjust.
- **Archive**: with physical stock above 0, the demo's "Can't archive yet" sheet; otherwise the
  confirm sheet. `ARCHIVE_NOT_EMPTY_MESSAGE` or a stale `CONFLICT` from `archive` shows inside the
  sheet. After archiving the page shows its archived state (no navigation).

### Demo store and docs

- **Dose sheet** (`DoseSheet` in `components/sheets.tsx`, opened from Home and Health): remove
  the "Record stock use too?" step, so logging a dose only logs the dose. It returns with the
  prescription screens (VC-02-APP / IN-03-RX-APP) on `inventory.use`. Note it in the decisions
  entry.
- Remove the store's supply actions the screens no longer call (`addSupply`, restock, `consume`,
  dispose, adjust, reverse, `archiveSupply`) and `derive.ts`'s supply helpers (`supplyStats`,
  `batchState`, `consumptionOrder`) with their tests, once the dose step is gone and nothing
  else uses them. Keep `state.supplies` and its seed: the demo inbox and the
  delete-account summary still read them until RM-04-APP and FN-02. A demo supply reminder's Open
  supply then lands on "Supply not found" (accepted; RM-04-APP replaces it).
- `SCREEN_TRANSITIONS`: `supplies/[id]/index` (page) and `supplies/[id]/edit` (task) in place of
  `supplies/[id]`.
- `apps/mobile/AGENTS.md`: the `expiresSoon` item field, `includeEmptyBatches` on `get`, and a short "Screens on the data layer"
  note with the patterns above (live read with the date tick, errors helper, disabled submit).
- `docs/backlog.csv`: IN-04 and RM-02-IN to Done (merged; the IN-04 decision says so);
  IN-01-APP to IN-04-APP to In Review when the PR opens. `docs/decisions.md`: a dated entry for
  this design.
- Commits use the ticket whose part they deliver (`IN-01-APP:` list and form, `IN-02-APP:`
  restock and batches, `IN-03-APP:` use, dispose, adjust, reverse and activity, `IN-04-APP:`
  threshold, lead, badges, archive and `expiresSoon`; the dose-step removal and
  `includeEmptyBatches` go with `IN-03-APP`).

## Edge cases

- No pets in the database: no chips, no "Used by", no "For"; supplies show Household.
- A linked pet archived later: still shown on the supply (from `pets: [{ archived }]`) and on
  edit, never offered in pickers.
- The supply archived while its page or edit form is open: the page re-reads to the archived
  state; a save on edit gets `NOT_FOUND` and leaves to the page.
- Another write (the reminder pass, another screen) while a sheet is open: the page re-reads; the
  sheet keeps its input, and the data layer judges the write against current stock.
- Midnight passes with the page open: the tick re-reads, a batch turns Expired and its banner
  appears; Use is disabled if nothing usable is left.
- A threshold of 0: Low stock means out of usable stock; the form accepts 0.
- Discrete units (pieces, tablets, capsules, sachets): a decimal is the data layer's field error,
  shown under the field.
- Very long names: wrap as in the demo (150 characters max on the form).
- Read failure: the error state with Try again; a write failure other than the known codes: the
  generic message, input kept.

## Tests

- `src/data/inventory`: `includeEmptyBatches` — an emptied batch and a zero opening batch are
  returned with it and not without it, order kept, `expiresSoon` false when empty, an archived
  supply's empty batches readable.
- `src/data/inventory`: `expiresSoon` on items — within the lead, outside it, expired batch only,
  undated batch, empty batch, lead change, archived, on `list`, `get` and a write's result.
- `src/lib/supplies/*.test.ts`: labels and plurals; form to create and update input (trimming,
  threshold text kept, cleared threshold `null` on edit and omitted on add, lead); item to form;
  data errors to screen errors (field, conflict with current, not found, unknown); item badge
  precedence and batch status; page banners; activity rows (each type, reversible or not,
  reversed); the date tick's next change time for a zone (pure part, with a fixed clock).
- Round trips through the real data layer in node SQLite where a helper builds a request: add
  then edit then archive with the helpers' output, so the request shapes are proven against the
  repository, not just typed.
- Before handing over: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm
  test` (e2e needs Docker, not available here; CI runs it), and the routes test in
  `motion.test.ts`.

## Left to the builder

- Exact skeleton layout, spacing and which kit components carry each state.
- How the form component splits add and edit differences (props or a mode).
- Helper file names inside `src/lib/supplies/`, and whether small helpers merge.
- Where the "Show more" activity count lives (state in the page is fine).

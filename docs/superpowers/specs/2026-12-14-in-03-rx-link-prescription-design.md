# IN-03-RX — Link a prescription to a household supply

Date: 14 Dec 2026 · Status: approved 14 Dec 2026 · Ticket: IN-03-RX · Branch:
`IN-03-RX-link-prescription` · Spec: `docs/spec/epics/VC.md` (VC-02 design notes),
`docs/spec/epics/IN.md` (IN-03), IN-03 design (`2026-12-13-in-03-record-use-design.md`).

## Intent

An owner links a prescription to the household supply it is given from. Then the IN-03 use sheet
can record which prescription a use was for. IN-03's `use` already accepts a `prescriptionId`, and
it checks the link. But nothing in the data layer can set `prescriptions.inventory_item_id`, so IN-03
stays In Review until this lands. This ticket covers the phone data layer only. The screens are
`IN-03-RX-APP` (supply picker on the prescription form) and `IN-03-APP` (prescription picker on the
use sheet).

## Goals and non-goals

- Goal: `prescriptions.create` and `update` set or clear the link. `Prescription` returns it.
  The inventory item detail lists the prescriptions linked to it, so the use sheet can offer them.
- Non-goal: any quantity, dose or unit meaning. Per VC-02, the link "never implies dose/unit
  conversion": it isn't a dose per use or a pack size, and logging a dose never touches stock.
- Anti-goal: linking changes nothing else. It doesn't add pet links to the item, doesn't deduct
  stock and doesn't create reminders.

## Approaches

- **Chosen: no pet rule, follow VC-02 exactly.** The item only has to be the owner's and not
  archived. A supply's IN-01 pet links don't matter. A supply with no pets is a household supply,
  and a supply linked only to Mia may back Rex's prescription. The use sheet sends only the
  `prescriptionId`, which already carries the pet. It doesn't send `petId`, which IN-03 checks
  against the item's pets. The owner chose this on 14 Dec 2026.
- Rejected: the item must be linked to the prescription's pet. It keeps links tidy, but IN-01's
  item edit would then have to block or break the link when that pet is unlinked. That couples two
  stories and isn't in the spec.
- Rejected: linking adds the pet to the item automatically. That's a cross-feature side effect the
  guardrails rule out.

## Design

No data migration (an index came later; see Found in review). `prescriptions.inventory_item_id` (0007) exists, and 0015's triggers already refuse
another owner's item.

- **Contract.**
  - `CreatePrescriptionInput.inventoryItemId?: string`.
  - `UpdatePrescriptionInput.inventoryItemId?: string | null`: `null` clears the link, and leaving
    it out keeps it.
  - `Prescription.inventoryItemId: string | null`, also in `get`, `listForPet` and the timeline.
- **Rules.**
  - On create, and on an update that sends a different item: an unknown, malformed, another
    owner's or archived item is `NOT_FOUND`, the same as `petId`. This error comes after the
    shape check and before a stale-version `CONFLICT`, as in IN-01.
  - Resending the item that is already linked is no change, even if that item has been archived
    since. A link made before an archive is kept, as IN-01 does for pets.
  - Any category can be linked; a prescription diet is food.
- **Lifecycle.** The link stays when the prescription is stopped, voided or edited otherwise, and
  when the item is archived. History is preserved. A voided prescription can't be updated
  (`CONFLICT`, as today).
- **Versioning and change log.**
  - A link change bumps the record's `version`, not its `schedule_version`, so doses aren't rebuilt.
  - The change log lists `inventoryItemId` in `prescription.created` when it is set, and in
    `prescription.updated` when it changes.
- **Inventory item detail.** `InventoryItemDetail.prescriptions` lists
  `{ id, petId, petName, medicationName }`.
  - It includes the linked prescriptions that `use` accepts: not voided, and pet not archived.
    Stopped and ended ones are included.
  - Sorted by medication name (case-insensitive), then ID.
  - Every inventory write returns the detail, so writes return the list too.
- **App notes (AGENTS.md).**
  - Inventory screens add `care_records` and `prescriptions` to their watch list.
  - The use sheet sends `prescriptionId` without `petId`.
  - The prescription form's supply picker offers the owner's items that aren't archived (`inventory.list`).

## Our calls

- `petName` is in the detail list so the use sheet can label "Apoquel · Rex" without a second read.
- Clearing a link on a voided prescription isn't possible, because a voided record is read-only.
  FN-02 account deletion clears links itself (noted in 0015).
- Backlog: `IN-03-RX` moves to In Progress, then In Review. `IN-03-RX-APP` is added for the
  prescription form's supply picker. `IN-03` is marked Done when this merges.
- The parked API isn't changed.

## Left to the builder

- Where the item check sits in `update`: around `readForChange`, keeping the error order above.
- Test names and fixtures, reusing `inventory-test-setup.ts` and the prescription `edit-fixture.ts`.

## Found in review

The final review found that no index covers the item detail's list of linked prescriptions, which runs on
every inventory read and write. Migration 0016 adds `prescriptions_owner_id_inventory_item_id_idx`
on `(owner_id, inventory_item_id)`, the same name and columns as the PostgreSQL baseline. It is an
index only; no data or rule changes.

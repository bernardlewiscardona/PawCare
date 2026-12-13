import {
  MAX_QUANTITY_MILLI,
  allocateUse,
  batchExpiryStatus,
  fromMilli,
  isRuleError,
  normalizeStockReason,
  toPositiveMilli,
  toSignedMilli,
  type FieldErrors,
  type RuleError,
} from '@pawcare/core';
import { ownerToday } from '../care-records/care-record';
import { recordChange } from '../change-log';
import type { DataDeps } from '../deps';
import { conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import type { SqlConnection } from '../sql';
import type {
  AdjustStockInput,
  DisposeStockInput,
  InventoryItemDetail,
  ReverseStockInput,
  StockActivityEntry,
  StockActivityPage,
  StockActivityQuery,
  StockTransactionType,
  UseStockInput,
} from '../types';
import { isArchived, readItemDetail } from './inventory-repository';

// IN-03: use, disposal, adjustment and reversal are new ledger transactions; earlier ones never
// change. Each entry's trigger moves its batch's balance, and `remaining_milli >= 0` is the
// backstop: the checks below refuse first, with the refreshed item for the screen.

/** `CONFLICT` when a batch (or the item's usable stock) holds less than asked. */
export const NOT_ENOUGH_STOCK_MESSAGE =
  'Not enough stock. Review the current balance and try again.';
/** On `batchId` when a use names an expired batch. */
export const EXPIRED_BATCH_MESSAGE = 'This batch has expired. Dispose of it instead.';
/** On `petId` when the pet isn't one of the item's linked pets. */
export const PET_NOT_LINKED_MESSAGE = "This pet isn't linked to this supply.";
/** On `prescriptionId` when the prescription names another item, or none. */
export const PRESCRIPTION_NOT_LINKED_MESSAGE = "This prescription isn't linked to this supply.";
/** On `prescriptionId` when it belongs to a pet other than `petId`. */
export const PRESCRIPTION_OTHER_PET_MESSAGE = 'This prescription is for another pet.';
/** `CONFLICT` when a batch would go over 999,999,999.999, the most a quantity can be. */
export const BATCH_LIMIT_MESSAGE = 'This would take the batch over 999,999,999.999.';
/** `CONFLICT` when the entry already has its reversal. */
export const ALREADY_REVERSED_MESSAGE = 'This entry was already reversed.';
/** `CONFLICT` when undoing the entry would take a batch below zero (e.g. a restock since used). */
export const REVERSAL_BLOCKED_MESSAGE =
  'Reversing this entry would take a batch below zero. Record an adjustment instead.';
/** On `transactionId` for the opening entry or a reversal. */
export const NOT_REVERSIBLE_MESSAGE = "This entry can't be reversed. Record an adjustment instead.";

export type MovementType = 'USE' | 'DISPOSE' | 'ADJUST' | 'REVERSE';

interface BatchRow {
  id: string;
  expires_on: string | null;
  remaining_milli: number;
}

/** The item with its batches, for a write: unknown, another owner's or archived → `NOT_FOUND`. */
export async function loadWritableItem(
  c: SqlConnection,
  ownerId: string,
  itemId: string,
  today: string,
): Promise<InventoryItemDetail> {
  const item = await readItemDetail(c, ownerId, itemId, today);
  // An archived item (IN-04) is read-only history.
  if (!item || (await isArchived(c, ownerId, item.id))) throw notFound();
  return item;
}

/** One batch of this item, empty or not, or `undefined`. */
export async function readBatch(
  c: SqlConnection,
  ownerId: string,
  itemId: string,
  batchId: string,
): Promise<BatchRow | undefined> {
  if (!UUID.test(batchId)) return undefined;
  return c.get<BatchRow>(
    `SELECT id, expires_on, remaining_milli FROM stock_batches
     WHERE owner_id = ? AND item_id = ? AND id = ?`,
    [ownerId, itemId, batchId],
  );
}

/**
 * Inserts a transaction and one entry per batch (`milli` is signed); the entries' trigger moves the
 * balances. `request_key` is the transaction's own ID. Returns that ID.
 */
export async function insertTransaction(
  c: SqlConnection,
  deps: DataDeps,
  row: {
    ownerId: string;
    itemId: string;
    type: MovementType;
    reason?: string | null;
    petId?: string | null;
    prescriptionId?: string | null;
    reversesTransactionId?: string | null;
    entries: readonly { batchId: string; milli: number }[];
  },
): Promise<string> {
  const id = deps.newId();
  await c.run(
    `INSERT INTO stock_transactions (id, owner_id, item_id, type, reason, pet_id, prescription_id,
       reverses_transaction_id, request_key, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      row.ownerId,
      row.itemId,
      row.type,
      row.reason ?? null,
      row.petId ?? null,
      row.prescriptionId ?? null,
      row.reversesTransactionId ?? null,
      id,
      deps.now().toISOString(),
    ],
  );
  for (const entry of row.entries) {
    await c.run(
      `INSERT INTO stock_entries (id, owner_id, item_id, transaction_id, transaction_type,
         batch_id, signed_quantity_milli) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [deps.newId(), row.ownerId, row.itemId, id, row.type, entry.batchId, entry.milli],
    );
  }
  return id;
}

/** The owner's active pet, or `NOT_FOUND`. */
async function checkPet(c: SqlConnection, ownerId: string, petId: string): Promise<void> {
  if (!UUID.test(petId)) throw notFound();
  const pet = await c.get<{ archived: number }>(
    'SELECT archived_at IS NOT NULL AS archived FROM pets WHERE owner_id = ? AND id = ?',
    [ownerId, petId],
  );
  if (!pet || pet.archived === 1) throw notFound();
}

/**
 * The owner's prescription that isn't voided (stopped is fine), of a pet that isn't archived, or
 * `NOT_FOUND`, as for `petId`.
 */
async function readPrescription(
  c: SqlConnection,
  ownerId: string,
  prescriptionId: string,
): Promise<{ pet_id: string; inventory_item_id: string | null }> {
  if (!UUID.test(prescriptionId)) throw notFound();
  const row = await c.get<{ pet_id: string; inventory_item_id: string | null }>(
    `SELECT p.pet_id, p.inventory_item_id FROM prescriptions p
     JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
     JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
     WHERE p.owner_id = ? AND p.record_id = ? AND r.status = 'ACTIVE'
       AND pet.archived_at IS NULL`,
    [ownerId, prescriptionId],
  );
  if (!row) throw notFound();
  return row;
}

/** Records stock used (IN-03); see `InventoryRepository.use`. */
export async function recordUse(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  dto: UseStockInput,
): Promise<InventoryItemDetail> {
  const today = await ownerToday(c, ownerId, deps);
  const item = await loadWritableItem(c, ownerId, dto.itemId, today);
  let batch: BatchRow | undefined;
  if (dto.batchId !== undefined) {
    batch = await readBatch(c, ownerId, item.id, dto.batchId);
    if (!batch) throw notFound();
  }
  if (dto.petId !== undefined) await checkPet(c, ownerId, dto.petId);
  const prescription =
    dto.prescriptionId === undefined
      ? undefined
      : await readPrescription(c, ownerId, dto.prescriptionId);

  const errors: FieldErrors = {};
  const milli = toPositiveMilli(dto.quantity, item.unit);
  if (isRuleError(milli)) errors.quantity = [milli.error];
  if (batch && batchExpiryStatus(batch.expires_on, today) === 'EXPIRED') {
    errors.batchId = [EXPIRED_BATCH_MESSAGE];
  }
  if (dto.petId !== undefined && !item.pets.some((p) => p.id === dto.petId)) {
    errors.petId = [PET_NOT_LINKED_MESSAGE];
  }
  if (prescription && prescription.inventory_item_id !== item.id) {
    errors.prescriptionId = [PRESCRIPTION_NOT_LINKED_MESSAGE];
  } else if (prescription && dto.petId !== undefined && prescription.pet_id !== dto.petId) {
    errors.prescriptionId = [PRESCRIPTION_OTHER_PET_MESSAGE];
  }
  if (isRuleError(milli) || Object.keys(errors).length > 0) throw validationFailed(errors);

  let taken: { batchId: string; milli: number }[] | null;
  if (batch) {
    taken = batch.remaining_milli >= milli ? [{ batchId: batch.id, milli }] : null;
  } else {
    // IN-02's batch order: earliest expiry first, unknown expiry last.
    const usable = await c.all<{ id: string; remaining_milli: number }>(
      `SELECT id, remaining_milli FROM stock_batches
       WHERE owner_id = ? AND item_id = ? AND remaining_milli > 0
         AND (expires_on IS NULL OR expires_on >= ?)
       ORDER BY expires_on IS NULL, expires_on, created_at, id`,
      [ownerId, item.id, today],
    );
    taken = allocateUse(
      usable.map((row) => ({ id: row.id, remainingMilli: row.remaining_milli })),
      milli,
    );
  }
  if (!taken) throw conflict(NOT_ENOUGH_STOCK_MESSAGE, item);

  const transactionId = await insertTransaction(c, deps, {
    ownerId,
    itemId: item.id,
    type: 'USE',
    petId: dto.petId,
    prescriptionId: dto.prescriptionId,
    entries: taken.map((t) => ({ batchId: t.batchId, milli: -t.milli })),
  });
  const fields = ['quantity'];
  if (dto.batchId !== undefined) fields.push('batchId');
  if (dto.petId !== undefined) fields.push('petId');
  if (dto.prescriptionId !== undefined) fields.push('prescriptionId');
  await recordChange(c, deps, {
    ownerId,
    entityType: 'stock_transaction',
    entityId: transactionId,
    entityVersion: 1,
    action: 'stock_transaction.use',
    fields,
  });
  return (await readItemDetail(c, ownerId, item.id, today))!;
}

/**
 * A disposal or adjustment of one batch: the item and batch (`NOT_FOUND`), the amount and reason
 * (field errors together), then the batch can't end below zero (`CONFLICT`).
 */
async function recordBatchChange(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  change: {
    itemId: string;
    batchId: string;
    reason: string;
    type: 'DISPOSE' | 'ADJUST';
    field: 'quantity' | 'change';
    /** The signed thousandths to add to the batch, or the rule's error. */
    toMilli: (item: InventoryItemDetail) => number | RuleError;
  },
): Promise<InventoryItemDetail> {
  const today = await ownerToday(c, ownerId, deps);
  const item = await loadWritableItem(c, ownerId, change.itemId, today);
  const batch = await readBatch(c, ownerId, item.id, change.batchId);
  if (!batch) throw notFound();

  const errors: FieldErrors = {};
  const milli = change.toMilli(item);
  if (isRuleError(milli)) errors[change.field] = [milli.error];
  const reason = normalizeStockReason(change.reason);
  if (isRuleError(reason)) errors.reason = [reason.error];
  if (isRuleError(milli) || isRuleError(reason)) throw validationFailed(errors);
  if (batch.remaining_milli + milli < 0) throw conflict(NOT_ENOUGH_STOCK_MESSAGE, item);
  if (batch.remaining_milli + milli > MAX_QUANTITY_MILLI) throw conflict(BATCH_LIMIT_MESSAGE, item);

  const transactionId = await insertTransaction(c, deps, {
    ownerId,
    itemId: item.id,
    type: change.type,
    reason,
    entries: [{ batchId: batch.id, milli }],
  });
  await recordChange(c, deps, {
    ownerId,
    entityType: 'stock_transaction',
    entityId: transactionId,
    entityVersion: 1,
    action: `stock_transaction.${change.type.toLowerCase()}`,
    fields: ['batchId', change.field, 'reason'],
  });
  return (await readItemDetail(c, ownerId, item.id, today))!;
}

/** Records stock thrown away (IN-03); see `InventoryRepository.dispose`. */
export function recordDispose(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  dto: DisposeStockInput,
): Promise<InventoryItemDetail> {
  return recordBatchChange(c, deps, ownerId, {
    ...dto,
    type: 'DISPOSE',
    field: 'quantity',
    toMilli: (item) => {
      const milli = toPositiveMilli(dto.quantity, item.unit);
      return isRuleError(milli) ? milli : -milli;
    },
  });
}

/** Corrects a batch's count (IN-03); see `InventoryRepository.adjust`. */
export function recordAdjust(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  dto: AdjustStockInput,
): Promise<InventoryItemDetail> {
  return recordBatchChange(c, deps, ownerId, {
    ...dto,
    type: 'ADJUST',
    field: 'change',
    toMilli: (item) => toSignedMilli(dto.change, item.unit),
  });
}

/**
 * An item's transactions, newest first (`recorded_at`, then ID, descending), each with its batches
 * (IN-03). Archived items are readable: their history stays.
 */
export async function readActivity(
  c: SqlConnection,
  ownerId: string,
  query: StockActivityQuery,
): Promise<StockActivityPage> {
  const { limit, cursor } = parsePageQuery(query);
  if (!UUID.test(query.itemId)) throw notFound();
  const item = await c.get<{ id: string }>(
    'SELECT id FROM inventory_items WHERE owner_id = ? AND id = ?',
    [ownerId, query.itemId],
  );
  if (!item) throw notFound();
  let after: { recorded_at: string; id: string } | undefined;
  if (cursor !== undefined) {
    after = await c.get<{ recorded_at: string; id: string }>(
      `SELECT recorded_at, id FROM stock_transactions
       WHERE owner_id = ? AND item_id = ? AND id = ?`,
      [ownerId, item.id, cursor],
    );
    if (!after) throw badCursor();
  }
  const rows = await c.all<{
    id: string;
    type: StockTransactionType;
    recorded_at: string;
    reason: string | null;
    pet_id: string | null;
    prescription_id: string | null;
    reverses_transaction_id: string | null;
    reversed_by: string | null;
  }>(
    `SELECT t.id, t.type, t.recorded_at, t.reason, t.pet_id, t.prescription_id,
            t.reverses_transaction_id,
            (SELECT r.id FROM stock_transactions r
             WHERE r.owner_id = t.owner_id AND r.reverses_transaction_id = t.id) AS reversed_by
     FROM stock_transactions t
     WHERE t.owner_id = ? AND t.item_id = ?
       AND (? IS NULL OR t.recorded_at < ? OR (t.recorded_at = ? AND t.id < ?))
     ORDER BY t.recorded_at DESC, t.id DESC
     LIMIT ?`,
    [
      ownerId,
      item.id,
      after?.id ?? null,
      after?.recorded_at ?? null,
      after?.recorded_at ?? null,
      after?.id ?? null,
      limit + 1,
    ],
  );
  const page = rows.slice(0, limit);
  const batches = new Map<string, StockActivityEntry['batches']>();
  const totals = new Map<string, number>();
  if (page.length > 0) {
    const entries = await c.all<{
      transaction_id: string;
      batch_id: string;
      batch_label: string | null;
      signed_quantity_milli: number;
    }>(
      `SELECT e.transaction_id, e.batch_id, b.batch_label, e.signed_quantity_milli
       FROM stock_entries e JOIN stock_batches b ON b.owner_id = e.owner_id AND b.id = e.batch_id
       WHERE e.owner_id = ? AND e.transaction_id IN (${page.map(() => '?').join(', ')})
       ORDER BY b.expires_on IS NULL, b.expires_on, b.created_at, b.id`,
      [ownerId, ...page.map((row) => row.id)],
    );
    for (const entry of entries) {
      const list = batches.get(entry.transaction_id) ?? [];
      list.push({
        batchId: entry.batch_id,
        batchLabel: entry.batch_label,
        quantity: fromMilli(entry.signed_quantity_milli),
      });
      batches.set(entry.transaction_id, list);
      totals.set(
        entry.transaction_id,
        (totals.get(entry.transaction_id) ?? 0) + entry.signed_quantity_milli,
      );
    }
  }
  return {
    data: page.map((row) => ({
      id: row.id,
      type: row.type,
      quantity: fromMilli(totals.get(row.id) ?? 0),
      recordedAt: row.recorded_at,
      reason: row.reason,
      petId: row.pet_id,
      prescriptionId: row.prescription_id,
      reversesTransactionId: row.reverses_transaction_id,
      reversedByTransactionId: row.reversed_by,
      batches: batches.get(row.id) ?? [],
    })),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

/** Undoes one entry (IN-03); see `InventoryRepository.reverse`. */
export async function recordReverse(
  c: SqlConnection,
  deps: DataDeps,
  ownerId: string,
  dto: ReverseStockInput,
): Promise<InventoryItemDetail> {
  const today = await ownerToday(c, ownerId, deps);
  const item = await loadWritableItem(c, ownerId, dto.itemId, today);
  if (!UUID.test(dto.transactionId)) throw notFound();
  const target = await c.get<{ id: string; type: StockTransactionType; reversed: number }>(
    `SELECT t.id, t.type, EXISTS (SELECT 1 FROM stock_transactions r
       WHERE r.owner_id = t.owner_id AND r.reverses_transaction_id = t.id) AS reversed
     FROM stock_transactions t WHERE t.owner_id = ? AND t.item_id = ? AND t.id = ?`,
    [ownerId, item.id, dto.transactionId],
  );
  if (!target) throw notFound();
  if (target.type === 'OPENING' || target.type === 'REVERSE') {
    throw validationFailed({ transactionId: [NOT_REVERSIBLE_MESSAGE] });
  }
  if (target.reversed === 1) throw conflict(ALREADY_REVERSED_MESSAGE, item);

  const entries = await c.all<{
    batch_id: string;
    signed_quantity_milli: number;
    remaining: number;
  }>(
    `SELECT e.batch_id, e.signed_quantity_milli, b.remaining_milli AS remaining
     FROM stock_entries e JOIN stock_batches b ON b.owner_id = e.owner_id AND b.id = e.batch_id
     WHERE e.owner_id = ? AND e.transaction_id = ?`,
    [ownerId, target.id],
  );
  // Each original entry is on its own batch (UNIQUE (transaction_id, batch_id)).
  if (entries.some((e) => e.remaining - e.signed_quantity_milli < 0)) {
    throw conflict(REVERSAL_BLOCKED_MESSAGE, item);
  }
  if (entries.some((e) => e.remaining - e.signed_quantity_milli > MAX_QUANTITY_MILLI)) {
    throw conflict(BATCH_LIMIT_MESSAGE, item);
  }

  const transactionId = await insertTransaction(c, deps, {
    ownerId,
    itemId: item.id,
    type: 'REVERSE',
    reversesTransactionId: target.id,
    entries: entries.map((e) => ({ batchId: e.batch_id, milli: -e.signed_quantity_milli })),
  });
  await recordChange(c, deps, {
    ownerId,
    entityType: 'stock_transaction',
    entityId: transactionId,
    entityVersion: 1,
    action: 'stock_transaction.reverse',
    fields: ['transactionId'],
  });
  return (await readItemDetail(c, ownerId, item.id, today))!;
}

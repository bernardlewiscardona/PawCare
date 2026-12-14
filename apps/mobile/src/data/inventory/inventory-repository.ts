import {
  EXPIRY_LEAD_DAYS,
  INVENTORY_CATEGORIES,
  INVENTORY_UNITS,
  batchExpiresSoon,
  batchExpiryStatus,
  checkDate,
  fromMilli,
  isRuleError,
  normalizeItemName,
  normalizeStockBatchLabel,
  toMilli,
  toPositiveMilli,
  type FieldErrors,
} from '@pawcare/core';
import { ownerToday, readOwnedPetId } from '../care-records/care-record';
import { recordChange } from '../change-log';
import type { Database, TableName } from '../database';
import type { DataDeps } from '../deps';
import { conflict, notFound, validationFailed } from '../errors';
import { UUID, badCursor, parsePageQuery } from '../paging';
import { CHOOSE_CATEGORY, CHOOSE_ITEM_UNIT } from '../shape';
import type { SqlConnection } from '../sql';
import type {
  AdjustStockInput,
  ArchiveInventoryItemInput,
  CreateInventoryItemInput,
  DisposeStockInput,
  InventoryCategory,
  InventoryItem,
  InventoryItemDetail,
  InventoryGetOptions,
  InventoryListQuery,
  InventoryPage,
  InventoryPetLink,
  InventoryUnit,
  RestockInput,
  ReverseStockInput,
  StockActivityPage,
  StockActivityQuery,
  UpdateInventoryItemInput,
  UseStockInput,
} from '../types';
import {
  parseAdjustStockInput,
  parseArchiveInventoryItemInput,
  parseCreateInventoryItemInput,
  parseDisposeStockInput,
  parseRestockInput,
  parseReverseStockInput,
  parseStockActivityQuery,
  parseUpdateInventoryItemInput,
  parseUseStockInput,
} from './inventory-input';
import { refreshInventoryAlerts } from './alerts';
import {
  readActivity,
  recordAdjust,
  recordDispose,
  recordReverse,
  recordUse,
} from './stock-movements';

export const INVENTORY_CONFLICT_MESSAGE =
  'This item was changed elsewhere. Review the latest version and try again.';
export const UNIT_FIXED_MESSAGE =
  "The unit can't change once an item has stock records. Add a new item instead.";

/** On `expiresOn` when the date has passed and `confirmExpired` wasn't sent: the screen asks. */
export const EXPIRED_RESTOCK_MESSAGE =
  'This date has passed. Confirm to record this stock as expired.';

/** IN-04: on `id` when archiving a supply that still has stock, expired stock included. */
export const ARCHIVE_NOT_EMPTY_MESSAGE =
  'This supply still has stock. Use, dispose of or adjust it to 0 before archiving.';

/** IN-04: on `expiryLeadDays` when it isn't 7 or 30. */
export const EXPIRY_LEAD_MESSAGE = 'Choose 7 or 30 days.';

export const WRITE_TABLES: readonly TableName[] = [
  'inventory_items',
  'inventory_pets',
  'stock_batches',
  'stock_transactions',
  'stock_entries',
  'inventory_alerts',
  'change_log',
];

export interface InventoryRepository {
  /**
   * Registers a household supply (IN-01): the item, its pet links, an opening batch and the
   * `OPENING` transaction with its entry, and the change log, in one write. `initialQuantity`
   * defaults to 0. IN-04: `lowStockThreshold` (a quantity by the same rule; none when not sent)
   * and `expiryLeadDays` (7 or 30, default 7). Errors in order: shape (`VALIDATION_FAILED`), a
   * pet that is unknown, another owner's or archived (`NOT_FOUND`), then every field error
   * together (`VALIDATION_FAILED`).
   */
  create(input: CreateInventoryItemInput): Promise<InventoryItem>;
  /**
   * The item with its batches that have stock left, each with its expiry status for the owner's
   * local date (IN-02), and the prescriptions linked to it that `use` accepts (IN-03-RX). Unknown,
   * malformed or another owner's → `NOT_FOUND`. IN-03-APP: `includeEmptyBatches` also returns the
   * batches at 0, in the same order, so Adjust can correct them.
   */
  get(id: string, options?: InventoryGetOptions): Promise<InventoryItemDetail>;
  /**
   * Changes the name, category and pet links (`petIds` replaces the set), and (IN-04) the
   * low-stock threshold (`null` clears it) and the expiry lead; each changed field bumps `version`
   * and is listed in the change log. The unit never changes:
   * the same unit counts as no change, another is a field error. Nothing changed returns the item
   * as it is. Errors in order: shape, `NOT_FOUND` (an unknown, another owner's or archived item, or
   * a pet that is unknown, another owner's, or archived and not already linked), stale `version` (`CONFLICT` with `details.current`), then
   * every field error together.
   */
  update(input: UpdateInventoryItemInput): Promise<InventoryItem>;
  /**
   * The owner's items by name (case-insensitive), then ID; default 20, at most 100. `petId`
   * (archived pets allowed) lists the items linked to that pet.
   */
  list(query?: InventoryListQuery): Promise<InventoryPage>;
  /**
   * Adds stock as a new batch (IN-02): the batch, a `RESTOCK` transaction with its entry, and the
   * change log, in one write; returns the item with its batches. Every restock is its own batch,
   * even with a label already used. A date that has passed needs `confirmExpired`, and the stock
   * then counts as expired. The item's details and `version` don't change. Errors in order: shape
   * (`VALIDATION_FAILED`), an unknown, another owner's or archived item (`NOT_FOUND`), then every
   * field error together (`VALIDATION_FAILED`).
   */
  restock(input: RestockInput): Promise<InventoryItemDetail>;
  /**
   * Records stock used (IN-03): from `batchId` only, or from usable batches earliest expiry first
   * (unknown expiry last), spanning several; never from an expired batch. One `USE` transaction
   * with an entry per batch, and the change log; returns the item with its batches. Errors in order:
   * shape (`VALIDATION_FAILED`); an unknown, another owner's or archived item, a batch not of this
   * item, an unknown or archived pet, an unknown or voided prescription (`NOT_FOUND`); every field
   * error together (`VALIDATION_FAILED`); then not enough stock (`CONFLICT` with `details.current`,
   * the refreshed item). The item's `version` doesn't change.
   */
  use(input: UseStockInput): Promise<InventoryItemDetail>;
  /**
   * Records stock thrown away from one batch, expired or not, with a reason (IN-03): a `DISPOSE`
   * transaction. Errors in order: shape; an unknown, another owner's or archived item or a batch not
   * of this item (`NOT_FOUND`); quantity and reason together (`VALIDATION_FAILED`); more than the
   * batch holds (`CONFLICT` with `details.current`).
   */
  dispose(input: DisposeStockInput): Promise<InventoryItemDetail>;
  /**
   * Corrects one batch's count by a signed `change`, with a reason (IN-03): an `ADJUST`
   * transaction. Errors as `dispose`; the batch can't end below zero (`CONFLICT`).
   */
  adjust(input: AdjustStockInput): Promise<InventoryItemDetail>;
  /**
   * The item's stock transactions, newest first, each with its batches and what it reverses or was
   * reversed by (IN-03); default 20, at most 100. Archived items are readable. Unknown, malformed
   * or another owner's item → `NOT_FOUND`.
   */
  activity(query: StockActivityQuery): Promise<StockActivityPage>;
  /**
   * Undoes one `RESTOCK`, `USE`, `DISPOSE` or `ADJUST` (IN-03): a `REVERSE` linked to it, with the
   * same batches and the opposite sign; stock put back on an expired batch stays expired. Errors in
   * order: shape; an unknown, another owner's or archived item, or a transaction not of this item
   * (`NOT_FOUND`); the opening entry or a reversal (`VALIDATION_FAILED` on `transactionId`); then
   * already reversed, or a batch would go below zero (`CONFLICT` with `details.current`: record an
   * adjustment instead).
   */
  reverse(input: ReverseStockInput): Promise<InventoryItemDetail>;
  /**
   * Archives a supply that holds no stock (IN-04): sets `archivedAt`, bumps `version`, resolves its
   * open alerts, and returns the item. Its ledger, pet links and prescription links stay; `get` and
   * `activity` still read it, `list` leaves it out, and every write on it is `NOT_FOUND`. There is
   * no un-archive. Errors in order: shape; an unknown, another owner's or archived supply
   * (`NOT_FOUND`); a stale `version` (`CONFLICT` with `details.current`); physical stock above 0
   * (`VALIDATION_FAILED` on `id`, `ARCHIVE_NOT_EMPTY_MESSAGE`).
   */
  archive(input: ArchiveInventoryItemInput): Promise<InventoryItem>;
}

interface ItemRow {
  id: string;
  name: string;
  category: InventoryCategory;
  unit: InventoryUnit;
  version: number;
  created_at: string;
  updated_at: string;
  physical_milli: number;
  usable_milli: number;
  low_stock_threshold_milli: number | null;
  expiry_lead_days: 7 | 30;
  archived_at: string | null;
  expires_soon: 0 | 1;
}

/**
 * Its three parameters are the owner's local date (`itemDateParams`): a batch dated before it has expired (IN-02), so
 * it counts in the physical quantity but not the usable one.
 */
const SELECT_ITEM = `
  SELECT i.id, i.name, i.category, i.unit, i.version, i.created_at, i.updated_at,
         i.low_stock_threshold_milli, i.expiry_lead_days, i.archived_at,
         (SELECT COALESCE(sum(b.remaining_milli), 0) FROM stock_batches b
          WHERE b.owner_id = i.owner_id AND b.item_id = i.id) AS physical_milli,
         (SELECT COALESCE(sum(b.remaining_milli), 0) FROM stock_batches b
          WHERE b.owner_id = i.owner_id AND b.item_id = i.id
            AND (b.expires_on IS NULL OR b.expires_on >= ?)) AS usable_milli,
         EXISTS (SELECT 1 FROM stock_batches b
          WHERE b.owner_id = i.owner_id AND b.item_id = i.id AND b.remaining_milli > 0
            AND b.expires_on IS NOT NULL AND b.expires_on >= ?
            AND date(b.expires_on, '-' || i.expiry_lead_days || ' days') <= ?) AS expires_soon
  FROM inventory_items i`;

/** `SELECT_ITEM`'s leading parameters: the owner's local date, once per use. */
const itemDateParams = (today: string) => [today, today, today];

const LIST_ORDER = 'ORDER BY i.name COLLATE NOCASE ASC, i.id ASC';

async function readPetLinks(
  c: SqlConnection,
  ownerId: string,
  itemIds: string[],
): Promise<Map<string, InventoryPetLink[]>> {
  const links = new Map<string, InventoryPetLink[]>();
  if (itemIds.length === 0) return links;
  const rows = await c.all<{ item_id: string; id: string; name: string; archived: number }>(
    `SELECT l.item_id, p.id, p.name, p.archived_at IS NOT NULL AS archived
     FROM inventory_pets l JOIN pets p ON p.owner_id = l.owner_id AND p.id = l.pet_id
     WHERE l.owner_id = ? AND l.item_id IN (${itemIds.map(() => '?').join(', ')})
     ORDER BY p.name ASC, p.id ASC`,
    [ownerId, ...itemIds],
  );
  for (const row of rows) {
    const list = links.get(row.item_id) ?? [];
    list.push({ id: row.id, name: row.name, archived: row.archived === 1 });
    links.set(row.item_id, list);
  }
  return links;
}

async function toItems(
  c: SqlConnection,
  ownerId: string,
  rows: ItemRow[],
): Promise<InventoryItem[]> {
  const links = await readPetLinks(
    c,
    ownerId,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    category: row.category,
    unit: row.unit,
    pets: links.get(row.id) ?? [],
    physicalQuantity: fromMilli(row.physical_milli),
    usableQuantity: fromMilli(row.usable_milli),
    lowStockThreshold:
      row.low_stock_threshold_milli === null ? null : fromMilli(row.low_stock_threshold_milli),
    expiryLeadDays: row.expiry_lead_days,
    // IN-04: an archived supply is never low (archiving needs zero stock).
    lowStock:
      row.archived_at === null &&
      row.low_stock_threshold_milli !== null &&
      row.usable_milli <= row.low_stock_threshold_milli,
    archivedAt: row.archived_at,
    // IN-04-APP: for the list's Expiring badge; an archived supply holds no stock anyway.
    expiresSoon: row.archived_at === null && row.expires_soon === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

/** One item of this owner, or `undefined`. */
async function readItem(
  c: SqlConnection,
  ownerId: string,
  id: string,
  today: string,
): Promise<InventoryItem | undefined> {
  if (!UUID.test(id)) return undefined;
  const row = await c.get<ItemRow>(`${SELECT_ITEM} WHERE i.owner_id = ? AND i.id = ?`, [
    ...itemDateParams(today),
    ownerId,
    id,
  ]);
  return row ? (await toItems(c, ownerId, [row]))[0] : undefined;
}

/** One item of this owner with its batches that have stock left, or `undefined`. */
export async function readItemDetail(
  c: SqlConnection,
  ownerId: string,
  id: string,
  today: string,
  { includeEmptyBatches = false }: InventoryGetOptions = {},
): Promise<InventoryItemDetail | undefined> {
  const item = await readItem(c, ownerId, id, today);
  if (!item) return undefined;
  const rows = await c.all<{
    id: string;
    batch_label: string | null;
    expires_on: string | null;
    remaining_milli: number;
  }>(
    `SELECT id, batch_label, expires_on, remaining_milli FROM stock_batches
     WHERE owner_id = ? AND item_id = ? AND (remaining_milli > 0 OR ?)
     ORDER BY expires_on IS NULL, expires_on, created_at, id`,
    [ownerId, item.id, includeEmptyBatches ? 1 : 0],
  );
  // IN-03-RX: the linked prescriptions `use` accepts (see readPrescription in stock-movements.ts).
  const prescriptions = await c.all<{
    id: string;
    pet_id: string;
    pet_name: string;
    medication_name: string;
  }>(
    `SELECT p.record_id AS id, p.pet_id, pet.name AS pet_name, p.medication_name
     FROM prescriptions p
     JOIN care_records r ON r.owner_id = p.owner_id AND r.id = p.record_id
     JOIN pets pet ON pet.owner_id = p.owner_id AND pet.id = p.pet_id
     WHERE p.owner_id = ? AND p.inventory_item_id = ? AND r.status = 'ACTIVE'
       AND pet.archived_at IS NULL
     ORDER BY p.medication_name COLLATE NOCASE, p.record_id`,
    [ownerId, item.id],
  );
  return {
    ...item,
    batches: rows.map((row) => ({
      id: row.id,
      batchLabel: row.batch_label,
      expiresOn: row.expires_on,
      remainingQuantity: fromMilli(row.remaining_milli),
      status: batchExpiryStatus(row.expires_on, today),
      expiresSoon:
        row.remaining_milli > 0 && batchExpiresSoon(row.expires_on, today, item.expiryLeadDays),
    })),
    prescriptions: prescriptions.map((row) => ({
      id: row.id,
      petId: row.pet_id,
      petName: row.pet_name,
      medicationName: row.medication_name,
    })),
  };
}

export async function isArchived(c: SqlConnection, ownerId: string, id: string): Promise<boolean> {
  const row = await c.get<{ archived: number }>(
    'SELECT archived_at IS NOT NULL AS archived FROM inventory_items WHERE owner_id = ? AND id = ?',
    [ownerId, id],
  );
  return row?.archived === 1;
}

/**
 * The pets to link, once each. Each must be the owner's; an archived pet only if `keep` already
 * holds it (a link made before the archive). Anything else is `NOT_FOUND`, naming nothing.
 */
async function resolvePets(
  c: SqlConnection,
  ownerId: string,
  petIds: readonly string[],
  keep: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const unique = [...new Set(petIds)];
  for (const id of unique) {
    if (!UUID.test(id)) throw notFound();
    const pet = await c.get<{ archived: number }>(
      'SELECT archived_at IS NOT NULL AS archived FROM pets WHERE owner_id = ? AND id = ?',
      [ownerId, id],
    );
    if (!pet || (pet.archived === 1 && !keep.has(id))) throw notFound();
  }
  return unique;
}

function checkName(value: string, errors: FieldErrors): string {
  const name = normalizeItemName(value);
  if (isRuleError(name)) {
    errors.name = [name.error];
    return value;
  }
  return name;
}

function checkCategory(value: string, errors: FieldErrors): void {
  if (!(INVENTORY_CATEGORIES as readonly string[]).includes(value))
    errors.category = [CHOOSE_CATEGORY];
}

function isUnit(value: string): value is InventoryUnit {
  return (INVENTORY_UNITS as readonly string[]).includes(value);
}

/**
 * IN-04: the threshold in thousandths of `unit` (`null` clears it, `undefined` keeps it) and the
 * lead; errors go on `lowStockThreshold` (IN-01's quantity rule) and `expiryLeadDays`.
 */
function checkSettingRules(
  dto: { lowStockThreshold?: number | string | null; expiryLeadDays?: number },
  unit: InventoryUnit,
  errors: FieldErrors,
): { threshold: number | null | undefined; lead: 7 | 30 | undefined } {
  let threshold: number | null | undefined = dto.lowStockThreshold === null ? null : undefined;
  if (dto.lowStockThreshold != null) {
    const milli = toMilli(dto.lowStockThreshold, unit);
    if (isRuleError(milli)) errors.lowStockThreshold = [milli.error];
    else threshold = milli;
  }
  const lead = dto.expiryLeadDays;
  if (lead !== undefined && !(EXPIRY_LEAD_DAYS as readonly number[]).includes(lead)) {
    errors.expiryLeadDays = [EXPIRY_LEAD_MESSAGE];
  }
  return { threshold, lead: lead as 7 | 30 | undefined };
}

async function insertLinks(
  c: SqlConnection,
  ownerId: string,
  itemId: string,
  petIds: readonly string[],
  at: string,
): Promise<void> {
  for (const petId of petIds) {
    await c.run(
      'INSERT INTO inventory_pets (owner_id, item_id, pet_id, created_at) VALUES (?, ?, ?, ?)',
      [ownerId, itemId, petId, at],
    );
  }
}

export function createInventoryRepository(
  db: Database,
  deps: DataDeps,
  ownerId: string,
): InventoryRepository {
  /** A stock movement, then (IN-04) its supply's alerts, in the same write. */
  async function withAlerts<T>(
    c: SqlConnection,
    itemId: string,
    movement: () => Promise<T>,
  ): Promise<T> {
    const result = await movement();
    await refreshInventoryAlerts(c, deps, ownerId, itemId);
    return result;
  }

  return {
    async create(input) {
      const dto = parseCreateInventoryItemInput(input);
      return db.write(WRITE_TABLES, async (c) => {
        const petIds = await resolvePets(c, ownerId, dto.petIds ?? []);

        const errors: FieldErrors = {};
        const name = checkName(dto.name, errors);
        checkCategory(dto.category, errors);
        const unitOk = isUnit(dto.unit);
        if (!unitOk) errors.unit = [CHOOSE_ITEM_UNIT];
        // With no valid unit the quantity is still checked as a measured amount, so its own
        // error shows at the same time.
        const milli = toMilli(dto.initialQuantity ?? 0, unitOk ? dto.unit : 'GRAM');
        if (isRuleError(milli)) errors.initialQuantity = [milli.error];
        const { threshold, lead } = checkSettingRules(dto, unitOk ? dto.unit : 'GRAM', errors);
        if (Object.keys(errors).length > 0) throw validationFailed(errors);

        const at = deps.now().toISOString();
        const itemId = deps.newId();
        await c.run(
          `INSERT INTO inventory_items (id, owner_id, name, category, unit,
             low_stock_threshold_milli, expiry_lead_days, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [itemId, ownerId, name, dto.category, dto.unit, threshold ?? null, lead ?? 7, at, at],
        );
        await insertLinks(c, ownerId, itemId, petIds, at);

        const batchId = deps.newId();
        await c.run(
          `INSERT INTO stock_batches (id, owner_id, item_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          [batchId, ownerId, itemId, at, at],
        );
        const transactionId = deps.newId();
        await c.run(
          `INSERT INTO stock_transactions (id, owner_id, item_id, type, request_key, recorded_at)
           VALUES (?, ?, ?, 'OPENING', ?, ?)`,
          [transactionId, ownerId, itemId, transactionId, at],
        );
        // The entry's trigger adds the quantity to the batch.
        await c.run(
          `INSERT INTO stock_entries (id, owner_id, item_id, transaction_id, transaction_type,
             batch_id, signed_quantity_milli) VALUES (?, ?, ?, ?, 'OPENING', ?, ?)`,
          [deps.newId(), ownerId, itemId, transactionId, batchId, milli as number],
        );

        await recordChange(c, deps, {
          ownerId,
          entityType: 'inventory_item',
          entityId: itemId,
          entityVersion: 1,
          action: 'inventory_item.created',
          fields: ['name', 'category', 'unit', 'petIds', 'lowStockThreshold', 'expiryLeadDays'],
        });
        await recordChange(c, deps, {
          ownerId,
          entityType: 'stock_transaction',
          entityId: transactionId,
          entityVersion: 1,
          action: 'stock_transaction.opening',
          fields: ['quantity'],
        });
        await refreshInventoryAlerts(c, deps, ownerId, itemId);
        return (await readItem(c, ownerId, itemId, await ownerToday(c, ownerId, deps)))!;
      });
    },

    async get(id, options) {
      const item = await db.read(async (c) =>
        readItemDetail(c, ownerId, id, await ownerToday(c, ownerId, deps), options),
      );
      if (!item) throw notFound();
      return item;
    },

    async update(input) {
      const dto = parseUpdateInventoryItemInput(input);
      return db.write(WRITE_TABLES, async (c) => {
        const today = await ownerToday(c, ownerId, deps);
        const current = await readItem(c, ownerId, dto.id, today);
        // An archived item (IN-04) is read-only history, as an archived pet's records are.
        if (!current || (await isArchived(c, ownerId, current.id))) throw notFound();
        const linked = new Set(current.pets.map((p) => p.id));
        const petIds =
          dto.petIds === undefined ? undefined : await resolvePets(c, ownerId, dto.petIds, linked);
        if (dto.version !== current.version) throw conflict(INVENTORY_CONFLICT_MESSAGE, current);

        const errors: FieldErrors = {};
        const name = dto.name === undefined ? current.name : checkName(dto.name, errors);
        const category = dto.category ?? current.category;
        if (dto.category !== undefined) checkCategory(dto.category, errors);
        if (dto.unit !== undefined && dto.unit !== current.unit) errors.unit = [UNIT_FIXED_MESSAGE];
        const settings = checkSettingRules(dto, current.unit, errors);
        if (Object.keys(errors).length > 0) throw validationFailed(errors);
        const held = (await c.get<{ milli: number | null }>(
          'SELECT low_stock_threshold_milli AS milli FROM inventory_items WHERE owner_id = ? AND id = ?',
          [ownerId, current.id],
        ))!.milli;
        const threshold = settings.threshold === undefined ? held : settings.threshold;
        const lead = settings.lead ?? current.expiryLeadDays;

        const fields: string[] = [];
        if (name !== current.name) fields.push('name');
        if (category !== current.category) fields.push('category');
        const added = petIds?.filter((id) => !linked.has(id)) ?? [];
        const removed = petIds ? [...linked].filter((id) => !petIds.includes(id)) : [];
        if (added.length > 0 || removed.length > 0) fields.push('petIds');
        if (threshold !== held) fields.push('lowStockThreshold');
        if (lead !== current.expiryLeadDays) fields.push('expiryLeadDays');
        if (fields.length === 0) return current;

        const at = deps.now().toISOString();
        const { changes } = await c.run(
          `UPDATE inventory_items SET name = ?, category = ?, low_stock_threshold_milli = ?,
             expiry_lead_days = ?, version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ?`,
          [name, category, threshold, lead, at, ownerId, current.id, current.version],
        );
        if (changes === 0) throw conflict(INVENTORY_CONFLICT_MESSAGE, current);
        for (const petId of removed) {
          await c.run(
            'DELETE FROM inventory_pets WHERE owner_id = ? AND item_id = ? AND pet_id = ?',
            [ownerId, current.id, petId],
          );
        }
        await insertLinks(c, ownerId, current.id, added, at);
        await recordChange(c, deps, {
          ownerId,
          entityType: 'inventory_item',
          entityId: current.id,
          entityVersion: current.version + 1,
          action: 'inventory_item.updated',
          fields,
        });
        await refreshInventoryAlerts(c, deps, ownerId, current.id);
        return (await readItem(c, ownerId, current.id, today))!;
      });
    },

    async list(query = {}) {
      const { limit, cursor } = parsePageQuery(query);
      return db.read(async (c) => {
        const today = await ownerToday(c, ownerId, deps);
        let petId: string | null = null;
        if (query.petId !== undefined) {
          const owned = await readOwnedPetId(c, ownerId, query.petId);
          if (owned === undefined) throw notFound();
          petId = owned;
        }
        // Archived items (IN-04) are left out; a pet's list holds only the items linked to it.
        const scope = `i.owner_id = ? AND i.archived_at IS NULL AND (? IS NULL OR EXISTS (
          SELECT 1 FROM inventory_pets l
          WHERE l.owner_id = i.owner_id AND l.item_id = i.id AND l.pet_id = ?))`;
        let after: { name: string; id: string } | undefined;
        if (cursor !== undefined) {
          after = await c.get<{ name: string; id: string }>(
            `SELECT i.name, i.id FROM inventory_items i WHERE ${scope} AND i.id = ?`,
            [ownerId, petId, petId, cursor],
          );
          if (!after) throw badCursor();
        }
        const rows = await c.all<ItemRow>(
          `${SELECT_ITEM}
           WHERE ${scope}
             AND (? IS NULL OR i.name > ? COLLATE NOCASE
               OR (i.name = ? COLLATE NOCASE AND i.id > ?))
           ${LIST_ORDER}
           LIMIT ?`,
          [
            ...itemDateParams(today),
            ownerId,
            petId,
            petId,
            after?.id ?? null,
            after?.name ?? null,
            after?.name ?? null,
            after?.id ?? null,
            limit + 1,
          ],
        );
        const page = rows.slice(0, limit);
        return {
          data: await toItems(c, ownerId, page),
          nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
        };
      });
    },

    async restock(input) {
      const dto = parseRestockInput(input);
      return db.write(WRITE_TABLES, async (c) => {
        const today = await ownerToday(c, ownerId, deps);
        const item = await readItem(c, ownerId, dto.itemId, today);
        // An archived item (IN-04) is read-only history.
        if (!item || (await isArchived(c, ownerId, item.id))) throw notFound();

        const errors: FieldErrors = {};
        const milli = toPositiveMilli(dto.quantity, item.unit);
        if (isRuleError(milli)) errors.quantity = [milli.error];
        let label: string | null = null;
        if (dto.batchLabel != null) {
          const checked = normalizeStockBatchLabel(dto.batchLabel);
          if (isRuleError(checked)) errors.batchLabel = [checked.error];
          else label = checked;
        }
        const expiresOn = dto.expiresOn ?? null;
        if (expiresOn !== null) {
          const date = checkDate(expiresOn);
          if (isRuleError(date)) errors.expiresOn = [date.error];
          else if (batchExpiryStatus(date, today) === 'EXPIRED' && dto.confirmExpired !== true) {
            errors.expiresOn = [EXPIRED_RESTOCK_MESSAGE];
          }
        }
        if (Object.keys(errors).length > 0) throw validationFailed(errors);

        const at = deps.now().toISOString();
        const batchId = deps.newId();
        await c.run(
          `INSERT INTO stock_batches (id, owner_id, item_id, batch_label, expires_on, created_at,
             updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [batchId, ownerId, item.id, label, expiresOn, at, at],
        );
        const transactionId = deps.newId();
        await c.run(
          `INSERT INTO stock_transactions (id, owner_id, item_id, type, request_key, recorded_at)
           VALUES (?, ?, ?, 'RESTOCK', ?, ?)`,
          [transactionId, ownerId, item.id, transactionId, at],
        );
        // The entry's trigger adds the quantity to the batch.
        await c.run(
          `INSERT INTO stock_entries (id, owner_id, item_id, transaction_id, transaction_type,
             batch_id, signed_quantity_milli) VALUES (?, ?, ?, ?, 'RESTOCK', ?, ?)`,
          [deps.newId(), ownerId, item.id, transactionId, batchId, milli as number],
        );
        const fields = ['quantity'];
        if (label !== null) fields.push('batchLabel');
        if (expiresOn !== null) fields.push('expiresOn');
        await recordChange(c, deps, {
          ownerId,
          entityType: 'stock_transaction',
          entityId: transactionId,
          entityVersion: 1,
          action: 'stock_transaction.restock',
          fields,
        });
        await refreshInventoryAlerts(c, deps, ownerId, item.id);
        return (await readItemDetail(c, ownerId, item.id, today))!;
      });
    },

    async use(input) {
      const dto = parseUseStockInput(input);
      return db.write(WRITE_TABLES, (c) =>
        withAlerts(c, dto.itemId, () => recordUse(c, deps, ownerId, dto)),
      );
    },

    async dispose(input) {
      const dto = parseDisposeStockInput(input);
      return db.write(WRITE_TABLES, (c) =>
        withAlerts(c, dto.itemId, () => recordDispose(c, deps, ownerId, dto)),
      );
    },

    async adjust(input) {
      const dto = parseAdjustStockInput(input);
      return db.write(WRITE_TABLES, (c) =>
        withAlerts(c, dto.itemId, () => recordAdjust(c, deps, ownerId, dto)),
      );
    },

    async activity(query) {
      const dto = parseStockActivityQuery(query);
      return db.read((c) => readActivity(c, ownerId, dto));
    },

    async archive(input) {
      const dto = parseArchiveInventoryItemInput(input);
      return db.write(WRITE_TABLES, async (c) => {
        const today = await ownerToday(c, ownerId, deps);
        const current = await readItem(c, ownerId, dto.id, today);
        if (!current || current.archivedAt !== null) throw notFound();
        if (dto.version !== current.version) throw conflict(INVENTORY_CONFLICT_MESSAGE, current);
        if (current.physicalQuantity > 0) {
          throw validationFailed({ id: [ARCHIVE_NOT_EMPTY_MESSAGE] });
        }

        const at = deps.now().toISOString();
        const { changes } = await c.run(
          `UPDATE inventory_items SET archived_at = ?, version = version + 1, updated_at = ?
           WHERE owner_id = ? AND id = ? AND version = ?`,
          [at, at, ownerId, current.id, current.version],
        );
        if (changes === 0) throw conflict(INVENTORY_CONFLICT_MESSAGE, current);
        await recordChange(c, deps, {
          ownerId,
          entityType: 'inventory_item',
          entityId: current.id,
          entityVersion: current.version + 1,
          action: 'inventory_item.archived',
          fields: ['archivedAt'],
        });
        await refreshInventoryAlerts(c, deps, ownerId, current.id);
        return (await readItem(c, ownerId, current.id, today))!;
      });
    },

    async reverse(input) {
      const dto = parseReverseStockInput(input);
      return db.write(WRITE_TABLES, (c) =>
        withAlerts(c, dto.itemId, () => recordReverse(c, deps, ownerId, dto)),
      );
    },
  };
}

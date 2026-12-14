import type { TableName } from '@/data';

/** What a supply read depends on (see the `inventory` contract in AGENTS.md). */
export const INVENTORY_TABLES: readonly TableName[] = [
  'inventory_items',
  'inventory_pets',
  'stock_batches',
  'stock_transactions',
  'stock_entries',
  'pets',
  'owners',
  'care_records',
  'prescriptions',
];

/** Reads every page of a cursor-paged read, 100 at a time. */
export async function readAllPages<T>(
  read: (cursor: string | undefined) => Promise<{ data: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    all.push(...page.data);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return all;
}

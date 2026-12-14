import { localClockTime, localDate } from '@pawcare/core';
import type { LedgerType } from '@/components/ui/rows';
import type { InventoryUnit, StockActivityEntry, StockTransactionType } from '../../data/types';
import { formatWhen } from '../format';
import { batchName, signedQuantityText } from './labels';

export type ActivityRow = {
  id: string;
  type: LedgerType;
  detail: string;
  quantity: string;
  /** Opens Reverse, or says the entry was already reversed. */
  tappable: boolean;
  reversed: boolean;
};

const LEDGER: Record<StockTransactionType, LedgerType> = {
  OPENING: 'opening',
  RESTOCK: 'restocked',
  USE: 'used',
  DISPOSE: 'disposed',
  ADJUST: 'adjusted',
  REVERSE: 'reversed',
};

/** One activity entry as a ledger row; the time is shown in the owner's zone. */
export function activityRow(
  entry: StockActivityEntry,
  unit: InventoryUnit,
  zone: string,
): ActivityRow {
  const at = new Date(entry.recordedAt);
  const when = formatWhen(localDate(zone, at), localClockTime(zone, at));
  const what = entry.reason ?? entry.batches.map((b) => batchName(b.batchLabel)).join(', ');
  return {
    id: entry.id,
    type: LEDGER[entry.type],
    detail: what ? `${when} · ${what}` : when,
    quantity: signedQuantityText(entry.quantity, unit),
    tappable: entry.type !== 'OPENING' && entry.type !== 'REVERSE',
    reversed: entry.reversedByTransactionId !== null,
  };
}

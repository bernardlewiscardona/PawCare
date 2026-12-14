import { describe, expect, it } from 'vitest';
import type { StockActivityEntry } from '../../data/types';
import { activityRow } from './activity';

const entry = (over: Partial<StockActivityEntry> = {}): StockActivityEntry => ({
  id: 't1',
  type: 'RESTOCK',
  quantity: 5,
  recordedAt: '2026-12-11T02:00:00.000Z',
  reason: null,
  petId: null,
  prescriptionId: null,
  reversesTransactionId: null,
  reversedByTransactionId: null,
  batches: [{ batchId: 'b1', batchLabel: 'A12', quantity: 5 }],
  ...over,
});

const ZONE = 'Asia/Manila';

describe('activityRow', () => {
  it('shows the opening entry, never tappable', () => {
    expect(
      activityRow(entry({ type: 'OPENING', quantity: 0, batches: [] }), 'TABLET', ZONE),
    ).toEqual({
      id: 't1',
      type: 'opening',
      detail: '11 Dec, 10:00 AM',
      quantity: '0 tablets',
      tappable: false,
      reversed: false,
    });
  });

  it('names the batches of a restock', () => {
    const row = activityRow(
      entry({
        batches: [
          { batchId: 'b1', batchLabel: 'A12', quantity: 2 },
          { batchId: 'b2', batchLabel: null, quantity: 3 },
        ],
      }),
      'TABLET',
      ZONE,
    );
    expect(row).toMatchObject({
      type: 'restocked',
      detail: '11 Dec, 10:00 AM · Batch A12, Unlabelled batch',
      quantity: '+5 tablets',
      tappable: true,
      reversed: false,
    });
  });

  it('prefers the reason', () => {
    expect(
      activityRow(entry({ type: 'DISPOSE', quantity: -2, reason: 'Spilled' }), 'TABLET', ZONE),
    ).toMatchObject({
      type: 'disposed',
      detail: '11 Dec, 10:00 AM · Spilled',
      quantity: '−2 tablets',
    });
  });

  it('marks a reversed entry, still tappable to say so', () => {
    expect(
      activityRow(
        entry({ type: 'USE', quantity: -1, reversedByTransactionId: 't9' }),
        'TABLET',
        ZONE,
      ),
    ).toMatchObject({ type: 'used', tappable: true, reversed: true });
  });

  it('never lets a reversal be tapped', () => {
    expect(
      activityRow(
        entry({ type: 'REVERSE', quantity: 1, reversesTransactionId: 't2' }),
        'TABLET',
        ZONE,
      ),
    ).toMatchObject({ type: 'reversed', tappable: false });
    expect(
      activityRow(entry({ type: 'ADJUST', quantity: 1, reason: 'Recount' }), 'GRAM', ZONE),
    ).toMatchObject({ type: 'adjusted', quantity: '+1 g', tappable: true });
  });
});

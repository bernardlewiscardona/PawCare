import { describe, expect, it } from 'vitest';
import { createDatabase } from '../database';
import { openNodeConnection } from '../testing/node-sqlite';
import { LATEST_VERSION, MIGRATIONS, migrate } from './index';

describe('prescription supply index (0016)', () => {
  it('indexes prescriptions by owner and supply, from an existing database', async () => {
    const old = openNodeConnection();
    for (const m of MIGRATIONS.filter((m) => m.version <= 15)) await old.exec(m.sql);
    await old.exec('PRAGMA user_version = 15');

    expect(await migrate(createDatabase(old))).toEqual({ from: 15, to: LATEST_VERSION });
    const columns = await old.all<{ name: string }>(
      'PRAGMA index_info(prescriptions_owner_id_inventory_item_id_idx)',
    );
    expect(columns.map((c) => c.name)).toEqual(['owner_id', 'inventory_item_id']);
  });

  it('is used to find the prescriptions linked to a supply', async () => {
    const conn = openNodeConnection();
    await migrate(createDatabase(conn));
    const plan = await conn.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT record_id FROM prescriptions
       WHERE owner_id = 'o' AND inventory_item_id = 'i'`,
    );
    expect(plan.map((p) => p.detail).join('\n')).toContain(
      'prescriptions_owner_id_inventory_item_id_idx',
    );
  });
});

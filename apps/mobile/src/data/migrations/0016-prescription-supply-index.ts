import type { Migration } from './index';

// IN-03-RX: the inventory item detail lists the prescriptions linked to a supply on every read and
// write, so index the link as the PostgreSQL baseline does
// (apps/api/prisma/migrations/20261123132746_erd_schema, same name and columns).
export const migration0016: Migration = {
  version: 16,
  name: 'prescription-supply-index',
  sql: `
CREATE INDEX prescriptions_owner_id_inventory_item_id_idx
  ON prescriptions (owner_id, inventory_item_id);
`,
};

import { defineMigration } from '@ttoss/postgresdb';

/**
 * `allow_below_min_balance` (`boolean NOT NULL DEFAULT false`) on ledger
 * transfers. The default fills existing rows and every row the previous
 * release inserts without naming the column, so no row is rewritten.
 */
export const ledgerTransferAllowBelowMinBalance = defineMigration({
  name: '2026-12-19-ledger-transfer-allow-below-min-balance',
  description:
    'allow_below_min_balance (boolean NOT NULL DEFAULT false) on ledger_transfers.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'ledger_transfers' }))) {
      return true;
    }
    return context.columnExists({
      table: 'ledger_transfers',
      column: 'allow_below_min_balance',
    });
  },
  up: async (context) => {
    context.say('adding allow_below_min_balance to ledger_transfers');
    await context.run({
      sql: 'ALTER TABLE ledger_transfers ADD COLUMN IF NOT EXISTS allow_below_min_balance boolean NOT NULL DEFAULT false;',
    });
  },
});

import { defineMigration } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';

const TABLES = ['action_stops', 'legal_holds'];

/** Who made a stop or a hold, and why, is null once erased; its row stays. */
export const stopAndHoldNamesErasable = defineMigration({
  name: '2026-12-28-stop-and-hold-names-erasable',
  description:
    'Makes reason and created_by of action_stops and legal_holds nullable.',
  isApplied: async (context) => {
    const required = await context.select({
      sql: `SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND is_nullable = 'NO'
               AND table_name IN ('action_stops', 'legal_holds')
               AND column_name IN ('reason', 'created_by')`,
    });
    return required.length === 0;
  },
  up: async (context) => {
    for (const table of TABLES) {
      context.say(`making reason and created_by of ${table} nullable`);
      await runGivingWay({
        context,
        sql: `ALTER TABLE IF EXISTS ${table}
                ALTER COLUMN reason DROP NOT NULL,
                ALTER COLUMN created_by DROP NOT NULL`,
      });
    }
  },
});

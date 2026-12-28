import { defineMigration } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';

const COLUMNS: Record<string, string[]> = {
  supervisions: ['config', 'config_salt', 'memory'],
  supervision_records: ['principal', 'memory', 'salts'],
  observations: [
    'value_salt',
    'observer_type',
    'observer_id',
    'observer_identity',
    'observer_salt',
  ],
};

/**
 * Erased content is null, and its row stays. The previous release erases
 * nothing and writes no `creator_commitment`, which sync adds nullable.
 */
export const supervisionContentErasable = defineMigration({
  name: '2026-12-28-supervision-content-erasable',
  description:
    'Makes the content columns of supervisions, supervision_records and observations nullable.',
  isApplied: async (context) => {
    const required = await context.select<{ name: string }>({
      sql: `SELECT table_name || '.' || column_name AS name
              FROM information_schema.columns
             WHERE table_schema = current_schema() AND is_nullable = 'NO'`,
    });
    const names = new Set(
      required.map(({ name }) => {
        return name;
      })
    );
    return !Object.entries(COLUMNS).some(([table, columns]) => {
      return columns.some((column) => {
        return names.has(`${table}.${column}`);
      });
    });
  },
  up: async (context) => {
    for (const [table, columns] of Object.entries(COLUMNS)) {
      context.say(`making the content of ${table} nullable`);
      const drops = columns.map((column) => {
        return `ALTER COLUMN ${column} DROP NOT NULL`;
      });
      await runGivingWay({
        context,
        sql: `ALTER TABLE IF EXISTS ${table} ${drops.join(', ')}`,
      });
    }
  },
});

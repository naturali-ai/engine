import { defineMigration } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';
import {
  backfill,
  behind,
  copyOf,
  syncName,
  WIDENED,
  type Widening,
} from './recordIdCopies';

/**
 * In place, `ALTER COLUMN … TYPE bigint` rewrites the table under an exclusive
 * lock; a copy and a trigger need one only for an instant.
 */
const expandSql = (args: { table: string; columns: readonly string[] }) => {
  const { table, columns } = args;
  const added = columns.map((column) => {
    return `ADD COLUMN IF NOT EXISTS ${copyOf(column)} bigint`;
  });
  const assigned = columns.map((column) => {
    return `NEW.${copyOf(column)} := NEW.${column};`;
  });
  return `
ALTER TABLE ${table} ${added.join(', ')};
CREATE OR REPLACE FUNCTION ${syncName(table)}() RETURNS trigger AS $$
BEGIN
  ${assigned.join('\n  ')}
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER ${syncName(table)}
  BEFORE INSERT OR UPDATE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION ${syncName(table)}();`;
};

/**
 * Every copy and its trigger exist, and no stored row lags behind. A table
 * with no rows, as `sync` builds it, holds nothing to copy.
 */
const isWidened = async (args: Widening) => {
  const { context, table, columns } = args;
  const rows = await context.select({ sql: `SELECT 1 FROM ${table} LIMIT 1` });
  if (rows.length === 0) return true;
  const trigger = await context.select({
    sql: `SELECT 1 FROM information_schema.triggers
           WHERE event_object_schema = current_schema()
             AND trigger_name = $1`,
    values: [syncName(table)],
  });
  const copies = await context.select({
    sql: `SELECT 1 FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = $1
             AND column_name = ANY($2) AND data_type = 'bigint'`,
    values: [table, columns.map(copyOf)],
  });
  if (trigger.length === 0 || copies.length !== columns.length) return false;
  const lagging = await context.select({
    sql: `SELECT 1 FROM ${table} WHERE ${behind(columns)} LIMIT 1`,
  });
  return lagging.length === 0;
};

/**
 * The expand of the tables' 64-bit ids. The previous release keeps reading and
 * writing the integer columns; the trigger keeps each copy equal to them.
 */
export const recordIdsBigint = defineMigration({
  name: '2026-12-27-record-ids-bigint',
  description:
    'A bigint copy of the integer ids of audit_entries, usage_events, usage_components and webhook_deliveries, kept equal by a trigger and backfilled in batches.',
  isApplied: async (context) => {
    for (const [table, columns] of Object.entries(WIDENED)) {
      if (!(await context.tableExists({ table }))) continue;
      if (!(await isWidened({ context, table, columns }))) return false;
    }
    return true;
  },
  up: async (context) => {
    for (const [table, columns] of Object.entries(WIDENED)) {
      if (!(await context.tableExists({ table }))) continue;
      context.say(`copying the ids of ${table} into bigint columns`);
      await runGivingWay({ context, sql: expandSql({ table, columns }) });
      await backfill({ context, table, columns });
    }
  },
});

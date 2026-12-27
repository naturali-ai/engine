import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';

/**
 * The integer columns of the tables that grow with traffic, keyed by table.
 * Each gets a 64-bit copy, `<column>_bigint`, that the contract swaps in.
 */
const WIDENED: Record<string, readonly string[]> = {
  audit_entries: ['id'],
  usage_events: ['id'],
  usage_components: ['id', 'usage_event_id'],
  webhook_deliveries: ['id'],
};

/** Rows per backfill statement: each holds its rows' locks only so long. */
const BATCH = 10_000;

const copyOf = (column: string) => {
  return `${column}_bigint`;
};

/** The trigger, and the function it calls, of a table's copies. */
const syncName = (table: string) => {
  return `${table}_ids_bigint`;
};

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

const behind = (columns: readonly string[]) => {
  return columns
    .map((column) => {
      return `${copyOf(column)} IS DISTINCT FROM ${column}`;
    })
    .join(' OR ');
};

type Widening = {
  context: MigrationContext;
  table: string;
  columns: readonly string[];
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

const backfill = async (args: Widening) => {
  const { context, table, columns } = args;
  const [range] = await context.select<{
    low: string | null;
    high: string | null;
  }>({ sql: `SELECT min(id) AS low, max(id) AS high FROM ${table}` });
  if (range?.low == null || range.high == null) return;
  const sets = columns.map((column) => {
    return `${copyOf(column)} = ${column}`;
  });
  for (let low = Number(range.low); low <= Number(range.high); low += BATCH) {
    await context.run({
      sql: `UPDATE ${table} SET ${sets.join(', ')}
             WHERE id >= $1::bigint AND id < $2::bigint AND (${behind(columns)})`,
      values: [low, low + BATCH],
    });
  }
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

import type { MigrationContext } from '@ttoss/postgresdb';

/**
 * The integer columns of the tables that grow with traffic, keyed by table.
 * Each gets a 64-bit copy, `<column>_bigint`, that the contract swaps in.
 */
export const WIDENED: Record<string, readonly string[]> = {
  audit_entries: ['id'],
  usage_events: ['id'],
  usage_components: ['id', 'usage_event_id'],
  webhook_deliveries: ['id'],
};

/** Rows per backfill statement: each holds its rows' locks only so long. */
const BATCH = 10_000;

export const copyOf = (column: string) => {
  return `${column}_bigint`;
};

/** The trigger, and the function it calls, of a table's copies. */
export const syncName = (table: string) => {
  return `${table}_ids_bigint`;
};

export const behind = (columns: readonly string[]) => {
  return columns
    .map((column) => {
      return `${copyOf(column)} IS DISTINCT FROM ${column}`;
    })
    .join(' OR ');
};

export type Widening = {
  context: MigrationContext;
  table: string;
  columns: readonly string[];
};

/** Copies every row whose copy lags behind its column, in batches of ids. */
export const backfill = async (args: Widening) => {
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

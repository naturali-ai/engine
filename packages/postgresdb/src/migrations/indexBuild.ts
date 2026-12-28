import type { MigrationContext } from '@ttoss/postgresdb';

/** The valid indexes among `names`; one a failed build left invalid is not. */
export const validIndexes = async (args: {
  context: MigrationContext;
  names: readonly string[];
}): Promise<Set<string>> => {
  const rows = await args.context.select<{ name: string }>({
    sql: `SELECT c.relname AS name FROM pg_index i
            JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.relname = ANY($1) AND i.indisvalid`,
    values: [args.names],
  });
  return new Set(
    rows.map((row) => {
      return row.name;
    })
  );
};

/**
 * `CONCURRENTLY` builds without blocking writes, and a failed build leaves an
 * invalid index that `IF NOT EXISTS` would keep: it is dropped first.
 * `definition` is the statement after `CREATE`, e.g. `INDEX ON t (c)`.
 */
export const buildIndexConcurrently = async (args: {
  context: MigrationContext;
  name: string;
  definition: string;
}) => {
  const { context, name, definition } = args;
  const invalid = await context.select({
    sql: `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.relname = $1 AND NOT i.indisvalid`,
    values: [name],
  });
  if (invalid.length > 0) {
    await context.run({ sql: `DROP INDEX CONCURRENTLY IF EXISTS ${name}` });
  }
  await context.run({
    sql: `CREATE ${definition.replace('INDEX', `INDEX CONCURRENTLY IF NOT EXISTS ${name}`)}`,
  });
};

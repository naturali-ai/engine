import type { defineMigration } from '@ttoss/postgresdb';

export type MigrationContext = Parameters<
  Parameters<typeof defineMigration>[0]['up']
>[0];

/** Bounds each wait of a drop, so a long transaction cannot hold the deploy. */
const LOCK_TIMEOUT_MS = 3_000;

type Queryable = object & { query: (sql: string) => Promise<unknown> };

const isQueryable = (connection: object): connection is Queryable => {
  return 'query' in connection && typeof connection.query === 'function';
};

export const dropIndexStatement = (name: string) => {
  return `DROP INDEX CONCURRENTLY IF EXISTS "${name}"`;
};

/** The names among `names` that are indexes of the `public` schema. */
export const existingIndexes = async (args: {
  context: MigrationContext;
  names: readonly string[];
}): Promise<Set<string>> => {
  const rows = await args.context.select<{ name: string }>({
    sql: `SELECT indexname AS name FROM pg_indexes
           WHERE schemaname = 'public' AND indexname = ANY($1)`,
    values: [args.names],
  });
  return new Set(
    rows.map((row) => {
      return row.name;
    })
  );
};

/**
 * Runs on one borrowed connection, because `lock_timeout` belongs to the
 * session and the concurrent drop cannot share a transaction with the `SET`.
 * Answers the error rather than throwing it: an index that stays costs space,
 * and never a deploy.
 */
export const dropIndexConcurrently = async (args: {
  context: MigrationContext;
  name: string;
}): Promise<string | undefined> => {
  const { connectionManager } = args.context.client;
  const connection = await connectionManager.getConnection({ type: 'write' });
  try {
    if (!isQueryable(connection)) return 'the connection cannot run a query';
    await connection.query(`SET lock_timeout = ${LOCK_TIMEOUT_MS}`);
    try {
      await connection.query(dropIndexStatement(args.name));
      return undefined;
    } finally {
      await connection.query('RESET lock_timeout');
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    connectionManager.releaseConnection(connection);
  }
};

import { SCHEMA_SYNC_OPTIONS } from '@naturali/engine-postgresdb';
import type { Sequelize } from '@ttoss/postgresdb';

import { errorCodeOf } from './lib/databaseErrorCode';

/** Longest single wait for a table: every later writer queues behind it. */
const TABLE_LOCK_TIMEOUT_MS = 3_000;

/** Lets those writers through before the next attempt. */
const RETRY_PAUSE_MS = 1_000;

/** Postgres' `lock_not_available`, raised when `lock_timeout` fires. */
const LOCK_NOT_AVAILABLE = '55P03';

const HOOK_NAME = 'boundTableLocks';

type Queryable = object & { query: (sql: string) => Promise<unknown> };

const isQueryable = (connection: object): connection is Queryable => {
  return 'query' in connection && typeof connection.query === 'function';
};

/**
 * Bounds the lock waits of every connection the pool hands out during `run`.
 * The sync gives no hold on the connection its DDL runs on, and `lock_timeout`
 * belongs to the session.
 */
const withBoundedLockWaits = async (args: {
  sequelize: Sequelize;
  timeoutMs: number;
  run: () => Promise<void>;
}): Promise<void> => {
  const { sequelize, timeoutMs, run } = args;
  const bounded = new Set<Queryable>();

  sequelize.addHook('afterPoolAcquire', HOOK_NAME, async (connection) => {
    if (!isQueryable(connection) || bounded.has(connection)) return;
    bounded.add(connection);
    await connection.query(`SET lock_timeout = ${timeoutMs}`);
  });

  try {
    await run();
  } finally {
    sequelize.removeHook('afterPoolAcquire', HOOK_NAME);
    for (const connection of bounded) {
      // A connection the pool has closed has nothing left to reset.
      await connection.query('RESET lock_timeout').catch(() => {});
    }
  }
};

/**
 * Syncs the schema without ever holding a table's writers for longer than
 * `TABLE_LOCK_TIMEOUT_MS`: a statement that waits past it gives way, and the
 * sync starts over, which repeats nothing already done. Fails once `timeoutMs`
 * has passed.
 */
export const syncSchemaGivingWay = async (args: {
  sequelize: Sequelize;
  timeoutMs: number;
}): Promise<void> => {
  const { sequelize, timeoutMs } = args;
  const deadline = Date.now() + timeoutMs;

  await withBoundedLockWaits({
    sequelize,
    timeoutMs: Math.min(TABLE_LOCK_TIMEOUT_MS, timeoutMs),
    run: async () => {
      for (;;) {
        try {
          await sequelize.sync(SCHEMA_SYNC_OPTIONS);
          return;
        } catch (error) {
          if (
            errorCodeOf(error) !== LOCK_NOT_AVAILABLE ||
            Date.now() >= deadline
          ) {
            throw error;
          }
          process.stderr.write(
            'schema sync: a table is in use by an open transaction, retrying\n'
          );
          await new Promise((resolve) => {
            setTimeout(resolve, RETRY_PAUSE_MS);
          });
        }
      }
    },
  });
};

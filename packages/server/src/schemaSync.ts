import {
  LOCK_TIMEOUT_MS,
  RESET_LOCK_TIMEOUT,
  retryGivingWay,
  SCHEMA_SYNC_OPTIONS,
  setLockTimeout,
} from '@naturali/engine-postgresdb';
import type { Sequelize } from '@ttoss/postgresdb';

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
    await connection.query(setLockTimeout({ timeoutMs }));
  });

  try {
    await run();
  } finally {
    sequelize.removeHook('afterPoolAcquire', HOOK_NAME);
    for (const connection of bounded) {
      // A connection the pool has closed has nothing left to reset.
      await connection.query(RESET_LOCK_TIMEOUT).catch(() => {});
    }
  }
};

/**
 * Syncs the schema without ever holding a table's writers for longer than
 * `LOCK_TIMEOUT_MS`: a statement that waits past it gives way, and the
 * sync starts over, which repeats nothing already done. Fails once `timeoutMs`
 * has passed. Its `CREATE INDEX` holds writers for the whole build, so an index
 * new on a table that holds rows is a migration's (`indexBuilds.test.mjs`).
 */
export const syncSchemaGivingWay = async (args: {
  sequelize: Sequelize;
  timeoutMs: number;
}): Promise<void> => {
  const { sequelize, timeoutMs } = args;
  const deadline = Date.now() + timeoutMs;

  await withBoundedLockWaits({
    sequelize,
    timeoutMs: Math.min(LOCK_TIMEOUT_MS, timeoutMs),
    run: () => {
      return retryGivingWay({
        deadline,
        attempt: () => {
          return sequelize.sync(SCHEMA_SYNC_OPTIONS);
        },
        say: (message) => {
          process.stderr.write(`schema sync: ${message}\n`);
        },
      });
    },
  });
};

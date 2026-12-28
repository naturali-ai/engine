import type { MigrationContext } from '@ttoss/postgresdb';

/** Bounds each wait of a migration's DDL, so a long transaction cannot hold the deploy. */
export const LOCK_TIMEOUT_MS = 3_000;

/** Lets the writers queued behind a wait through before the next attempt. */
const RETRY_PAUSE_MS = 1_000;

/** How long a migration keeps giving way before it fails the deploy. */
const GIVE_WAY_FOR_MS = 5 * 60_000;

/** Postgres' `lock_not_available`: a `lock_timeout` that ended. */
const isLockNotAvailable = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const original: unknown = 'original' in error ? error.original : undefined;
  return (
    typeof original === 'object' &&
    original !== null &&
    'code' in original &&
    original.code === '55P03'
  );
};

/**
 * Runs `sql` as one transaction whose lock waits end after `LOCK_TIMEOUT_MS`:
 * every later writer queues behind a waiting `ALTER TABLE`. A wait that ends
 * rolls the whole statement back, and it starts over.
 */
export const runGivingWay = async (args: {
  context: MigrationContext;
  sql: string;
}): Promise<void> => {
  const deadline = Date.now() + GIVE_WAY_FOR_MS;
  for (;;) {
    try {
      // One string: `SET LOCAL` holds for the implicit transaction it opens.
      await args.context.run({
        sql: `SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS};\n${args.sql}`,
      });
      return;
    } catch (error) {
      if (!isLockNotAvailable(error) || Date.now() >= deadline) throw error;
      args.context.say('a table is in use by an open transaction, retrying');
      await new Promise((resolve) => {
        setTimeout(resolve, RETRY_PAUSE_MS);
      });
    }
  }
};

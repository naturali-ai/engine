import type { MigrationContext } from '@ttoss/postgresdb';

import { errorCodeOf } from '../utils/databaseErrorCode';

/** Bounds each wait of schema DDL: every later writer queues behind it. */
export const LOCK_TIMEOUT_MS = 3_000;

/** Lets the writers queued behind a wait through before the next attempt. */
const RETRY_PAUSE_MS = 1_000;

/** How long a migration keeps giving way before it fails the deploy. */
const GIVE_WAY_FOR_MS = 5 * 60_000;

/** Postgres' `lock_not_available`: `NOWAIT`, or a `lock_timeout` that ended. */
export const isLockNotAvailable = (error: unknown): boolean => {
  return errorCodeOf(error) === '55P03';
};

/** Bounds the lock waits of a session, or of its transaction when `local`. */
export const setLockTimeout = (args: {
  timeoutMs: number;
  local?: boolean;
}): string => {
  return `SET ${args.local ? 'LOCAL ' : ''}lock_timeout = ${args.timeoutMs}`;
};

export const RESET_LOCK_TIMEOUT = 'RESET lock_timeout';

/**
 * Runs `attempt` until it ends without a lock wait running out: one that does
 * gives way for `RETRY_PAUSE_MS` and starts over. Fails once `deadline` passed.
 */
export const retryGivingWay = async (args: {
  deadline: number;
  attempt: () => Promise<unknown>;
  say: (message: string) => void;
}): Promise<void> => {
  for (;;) {
    try {
      await args.attempt();
      return;
    } catch (error) {
      if (!isLockNotAvailable(error) || Date.now() >= args.deadline) {
        throw error;
      }
      args.say('a table is in use by an open transaction, retrying');
      await new Promise((resolve) => {
        setTimeout(resolve, RETRY_PAUSE_MS);
      });
    }
  }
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
  await retryGivingWay({
    deadline: Date.now() + GIVE_WAY_FOR_MS,
    say: (message) => {
      args.context.say(message);
    },
    attempt: () => {
      // One string: `SET LOCAL` holds for the implicit transaction it opens.
      return args.context.run({
        sql: `${setLockTimeout({ timeoutMs: LOCK_TIMEOUT_MS, local: true })};\n${args.sql}`,
      });
    },
  });
};

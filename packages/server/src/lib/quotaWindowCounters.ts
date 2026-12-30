/**
 * The rows of `quota_window_counters`: one count per quota and window, or per
 * project or `key` too where the quota counts each apart, with the notice it
 * fired.
 */
import { createHash } from 'node:crypto';

import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { loggableError } from './loggableError';
import { asSqlRow, readSqlCount } from './sqlRow';

const log = createDebug('naturali-engine:quotas');

export type WindowCounter = {
  quotaId: number;
  /** Whose count this is, when the quota counts several apart. */
  owner: string | null;
  windowKey: string;
};

const ownerPrefix = (counter: WindowCounter): string => {
  return counter.owner === null ? '' : `${counter.owner}:`;
};

const rowOf = (counter: WindowCounter) => {
  return {
    quotaId: counter.quotaId,
    windowKey: `${ownerPrefix(counter)}${counter.windowKey}`,
  };
};

/** A `per_key` quota's `key` as an owner: one is as long as the column. */
export const keyOwner = (key: string): string => {
  return createHash('sha256').update(key).digest('hex');
};

/** Lets the next breach of each key of a `per_key` quota notify again. */
export const clearKeyNotices = async (args: {
  quotaId: number;
  keys: string[];
  windowKey: string;
  transaction: Transaction;
}): Promise<void> => {
  const { quotaId, keys, windowKey, transaction } = args;
  const rows = keys.map((key) => {
    return rowOf({ quotaId, owner: keyOwner(key), windowKey }).windowKey;
  });
  await db.QuotaWindowCounter.update(
    { firedAt: null },
    { where: { quotaId, windowKey: rows }, transaction }
  );
};

/**
 * Deletes the counts of windows before this one, of the same owner. Never a
 * later one: a request stamped before a boundary can count after it.
 */
export const dropPastWindows = async (
  counter: WindowCounter
): Promise<void> => {
  await db.sequelize.query(
    `DELETE FROM "quota_window_counters"
      WHERE "quota_id" = :quotaId AND "window_key" LIKE :owned
        AND "window_key" COLLATE "C" < :windowKey`,
    {
      replacements: { ...rowOf(counter), owned: `${ownerPrefix(counter)}%` },
    }
  );
};

/**
 * Counts one request and answers the new count, with whether its notice fired.
 * A single statement is both the increment and the check, and the composite
 * primary key serializes conflicting upserts, so it is exact across replicas.
 */
export const incrementCounter = async (args: {
  counter: WindowCounter;
  now: Date;
}): Promise<{ count: number; fired: boolean }> => {
  const [rows] = await db.sequelize.query(
    `INSERT INTO "quota_window_counters" ("quota_id", "window_key", "count", "updated_at")
     VALUES (:quotaId, :windowKey, 1, :now)
     ON CONFLICT ("quota_id", "window_key")
     DO UPDATE SET "count" = "quota_window_counters"."count" + 1, "updated_at" = :now
     RETURNING "count", "fired_at"`,
    { replacements: { ...rowOf(args.counter), now: args.now } }
  );
  const row = asSqlRow(rows[0]);
  const count = readSqlCount(row, 'count');
  if (count === 1) await dropPastWindows(args.counter);
  return { count, fired: row.fired_at !== null };
};

/** Gives back the claim made at `firedAt`, unless a changed limit cleared it. */
const releaseNotice = async (args: {
  counter: WindowCounter;
  firedAt: Date;
}): Promise<void> => {
  try {
    await db.QuotaWindowCounter.update(
      { firedAt: null },
      { where: { ...rowOf(args.counter), firedAt: args.firedAt } }
    );
  } catch (error) {
    log('releaseNotice: claim kept %o', loggableError(error));
  }
};

/**
 * Runs `notify` for the one request that claims the counter's notice. When it
 * answers that nothing was stored, or throws, the claim is given back and the
 * next breaching request notifies.
 */
export const notifyOnce = async (args: {
  counter: WindowCounter;
  now: Date;
  notify: () => Promise<boolean>;
}): Promise<void> => {
  const { counter, now: firedAt } = args;
  const [claimed] = await db.QuotaWindowCounter.update(
    { firedAt },
    { where: { ...rowOf(counter), firedAt: null } }
  );
  if (claimed === 0) return;
  let stored = false;
  try {
    stored = await args.notify();
  } finally {
    if (!stored) await releaseNotice({ counter, firedAt });
  }
};

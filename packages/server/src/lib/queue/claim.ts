import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../../db';
import { lockForTransaction } from '../advisoryLocks';
import type { Transaction } from '../dbTransaction';
import { leaseExpiry } from '../leases';
import { loggableError } from '../loggableError';
import type { StoredError } from '../storedError';
import type { Queue, QueueCap, QueueItem } from './types';

const log = createDebug('naturali-engine:queue');

/** The failure of an item whose worker died. */
export const INTERRUPTED: StoredError = {
  code: 'INTERRUPTED',
  message: 'The worker running the item stopped before it finished.',
};

/**
 * An item `t` no worker holds and whose time has come. What a claim also asks
 * (its thread, the queue's own condition, a slot) only narrows it, so a queue
 * with none of these has nothing to claim.
 */
const AVAILABLE = `t."failed_at" IS NULL
        AND t."available_at" <= :now
        AND (t."claimed_at" IS NULL OR t."lease_expires_at" < :now)`;

/** The names, of `names`, of the queues worth a claim. */
export const queuesWithWork = async (args: {
  names: string[];
  now: Date;
}): Promise<Set<string>> => {
  const [rows] = await db.sequelize.query(
    `SELECT q."name"
       FROM unnest(ARRAY[:names]::text[]) AS q("name")
      CROSS JOIN LATERAL (
            SELECT 1 FROM "queue_items" t
             WHERE t."queue" = q."name" AND ${AVAILABLE}
             LIMIT 1) due`,
    { replacements: { names: args.names, now: args.now } }
  );
  return new Set(
    (rows as Array<{ name: string }>).map(({ name }) => {
      return name;
    })
  );
};

type CandidateRow = {
  id: string;
  available_at: Date;
  cap_key: number | null;
  cap_limit: number | null;
  cap_slot: string | null;
};

type ClaimContext = {
  queue: Queue;
  transaction: Transaction;
  now: Date;
};

/**
 * Slots in use per limited key: the distinct slots of items held under a valid
 * lease, a failed item holding none.
 */
const usedSlots = (args: { queue: Queue; cap: QueueCap }): string => {
  const { cap, queue } = args;
  return `SELECT ${cap.key} AS cap_key, COUNT(DISTINCT ${cap.slot}) AS used
            FROM "queue_items" t
            ${queue.join ?? ''}
           WHERE t."queue" = :queue
             AND t."failed_at" IS NULL
             AND t."claimed_at" IS NOT NULL
             AND t."lease_expires_at" > :now
             AND ${cap.key} IS NOT NULL AND ${cap.limit} IS NOT NULL
           GROUP BY 1`;
};

/**
 * Locks the due items. `SKIP LOCKED` makes concurrent claimers partition the
 * due set. An item is due once available, unclaimed or past its holder's lease,
 * with no earlier pending item in its thread: a running, waiting or retrying
 * one keeps its place, so the thread runs one at a time and in order. Items of a
 * key with no slot left are passed over, so they fill no batch.
 */
const selectDue = async (
  args: ClaimContext & { limit: number }
): Promise<CandidateRow[]> => {
  const { queue } = args;
  const { cap } = queue;
  const [rows] = await db.sequelize.query(
    `SELECT t."id", t."available_at",
            ${cap ? cap.key : 'NULL::integer'} AS cap_key,
            ${cap ? cap.limit : 'NULL::integer'} AS cap_limit,
            ${cap ? cap.slot : 'NULL::text'} AS cap_slot
       FROM "queue_items" t
       ${queue.join ?? ''}
       ${cap ? `LEFT JOIN (${usedSlots({ queue, cap })}) u ON u.cap_key = ${cap.key}` : ''}
      WHERE t."queue" = :queue
        AND ${AVAILABLE}
        ${cap ? `AND (${cap.limit} IS NULL OR COALESCE(u.used, 0) < ${cap.limit})` : ''}
        AND (t."thread" IS NULL OR NOT EXISTS (
              SELECT 1 FROM "queue_items" e
               WHERE e."queue" = t."queue" AND e."thread" = t."thread"
                 AND e."failed_at" IS NULL AND e."id" < t."id"))
        ${queue.due ? `AND (${queue.due})` : ''}
      ORDER BY t."available_at" ASC, t."id" ASC
      LIMIT :limit
      FOR UPDATE OF t SKIP LOCKED`,
    {
      replacements: { queue: queue.name, now: args.now, limit: args.limit },
      transaction: args.transaction,
    }
  );
  return rows as CandidateRow[];
};

/**
 * {@link usedSlots} of `keys`. Each key's lock is taken first, in ascending
 * order, so that reading the slots and claiming is atomic per key across
 * processes: row locks alone only keep two workers off the same item. Unlimited
 * keys take no lock.
 */
const loadOccupancy = async (
  args: ClaimContext & { cap: QueueCap; keys: number[] }
): Promise<Map<number, number>> => {
  const { cap, queue, transaction } = args;
  for (const id of args.keys) {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction,
      namespace: cap.lock,
      id,
    });
  }
  const [rows] = await db.sequelize.query(
    `SELECT * FROM (${usedSlots({ queue, cap })}) u WHERE u.cap_key IN (:keys)`,
    {
      replacements: { queue: queue.name, now: args.now, keys: args.keys },
      transaction,
    }
  );
  return new Map(
    (rows as Array<{ cap_key: number; used: string }>).map((row) => {
      return [row.cap_key, Number(row.used)];
    })
  );
};

/**
 * The candidates their key has a slot for, oldest first; the rest stay due,
 * uncounted. A slot granted in this batch is shared by its other items, so work
 * that queues more of itself never blocks on itself.
 */
const withinCap = async (
  args: ClaimContext & { candidates: CandidateRow[] }
): Promise<CandidateRow[]> => {
  const { cap } = args.queue;
  const keys = new Set<number>();
  for (const { cap_key: key, cap_limit: limit } of args.candidates) {
    if (key !== null && limit !== null) keys.add(key);
  }
  if (!cap || keys.size === 0) return args.candidates;

  const occupancy = await loadOccupancy({
    ...args,
    cap,
    keys: [...keys].sort((a, b) => {
      return a - b;
    }),
  });
  const granted = new Map<number, Set<string | null>>();
  return args.candidates.filter((row) => {
    if (row.cap_key === null || row.cap_limit === null) return true;
    const slots = granted.get(row.cap_key) ?? new Set();
    granted.set(row.cap_key, slots);
    if (slots.has(row.cap_slot)) return true;
    const used = (occupancy.get(row.cap_key) ?? 0) + slots.size;
    if (used >= row.cap_limit) return false;
    slots.add(row.cap_slot);
    return true;
  });
};

const toItem = (row: InstanceType<typeof db.QueueItem>): QueueItem => {
  return {
    id: row.id,
    publicId: row.publicId,
    group: row.groupKey,
    thread: row.thread,
    payload: row.payload,
    attempts: row.attempts,
    failures: row.failures,
    effectStarted: row.effectStartedAt !== null,
    error: row.error,
  };
};

/**
 * Failures an interruption leaves: all of them where the item's effect had
 * started, or the queue never repeats.
 */
const failuresAfterInterruption = (queue: Queue): string => {
  if (queue.attempts === 'unlimited') return '"failures" + 1';
  const spent = `GREATEST("failures" + 1, ${queue.attempts})`;
  return queue.onInterrupted === 'fail'
    ? spent
    : `CASE WHEN "effect_started_at" IS NULL THEN "failures" + 1 ELSE ${spent} END`;
};

const markClaimed = async (
  args: ClaimContext & { ids: string[] }
): Promise<QueueItem[]> => {
  const { now, queue, transaction } = args;
  const interrupted = (value: string, otherwise: string) => {
    return db.sequelize.literal(
      `CASE WHEN "claimed_at" IS NULL THEN ${otherwise} ELSE ${value} END`
    );
  };
  const [, rows] = await db.QueueItem.update(
    {
      claimedAt: now,
      leaseExpiresAt: leaseExpiry({
        ttlMs: queue.leaseTtlMs(),
        now: now.getTime(),
      }),
      attempts: db.sequelize.literal('"attempts" + 1'),
      failures: interrupted(failuresAfterInterruption(queue), '"failures"'),
      error: interrupted(
        `${db.sequelize.escape(JSON.stringify(INTERRUPTED))}::json`,
        '"error"'
      ),
    },
    { where: { id: { [Op.in]: args.ids } }, transaction, returning: true }
  );
  const byId = new Map(
    rows.map((row) => {
      return [row.id, toItem(row)];
    })
  );
  return args.ids.flatMap((id) => {
    return byId.get(id) ?? [];
  });
};

type ClaimPass = {
  chosen: CandidateRow[];
  items: QueueItem[];
  /** Whether a candidate was left for want of a slot. */
  refused: boolean;
};

/**
 * One transaction. It ends before another begins, so no claimer holds one
 * pass's key locks while it waits for the next one's.
 */
const claimPass = (args: {
  queue: Queue;
  limit: number;
  now: Date;
}): Promise<ClaimPass> => {
  const { limit, now, queue } = args;
  return db.sequelize.transaction(async (transaction) => {
    const context = { queue, transaction, now };
    const candidates = await selectDue({ ...context, limit });
    const chosen = await withinCap({ ...context, candidates });
    const refused = chosen.length < candidates.length;
    if (chosen.length === 0) return { chosen, items: [], refused };
    const ids = chosen.map((row) => {
      return row.id;
    });
    return { chosen, items: await markClaimed({ ...context, ids }), refused };
  });
};

/**
 * Leases up to `limit` due items to the caller, oldest first. An item found
 * past its lease was interrupted, which counts as a failed attempt.
 *
 * A pass that leaves an item for want of a slot has found its key full, so the
 * next one passes that key over and goes on to the others; `limit` bounds the
 * passes.
 */
export const claimItems = async (args: {
  queue: Queue;
  limit: number;
  now?: Date;
}): Promise<QueueItem[]> => {
  const { limit, queue } = args;
  const now = args.now ?? new Date();
  const items: QueueItem[] = [];
  for (let pass = 1; ; pass += 1) {
    let claimed: ClaimPass;
    try {
      claimed = await claimPass({ queue, now, limit: limit - items.length });
    } catch (error) {
      // What earlier passes claimed is committed, and only the caller runs it.
      if (items.length === 0) throw error;
      log(
        'claimItems: queue=%s cut short %o',
        queue.name,
        loggableError(error)
      );
      break;
    }
    items.push(...claimed.items);
    for (const row of claimed.chosen) {
      const waitedMs = now.getTime() - new Date(row.available_at).getTime();
      queue.onClaimed?.({ at: now.getTime(), waitedMs: Math.max(0, waitedMs) });
    }
    if (!claimed.refused || items.length >= limit || pass >= limit) break;
  }
  log('claimItems: queue=%s claimed=%d', queue.name, items.length);
  return items;
};

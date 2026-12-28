import { Op } from '@ttoss/postgresdb';

import { db } from '../../db';
import { registeredConsumers } from './registry';
import type { Queue } from './types';

export type QueueReport = {
  queue: string;
  /** Unclaimed items past their `availableAt`. */
  waiting: number;
  /** Items held under a valid lease. */
  running: number;
  /** How long the oldest waiting item has been due; null when none waits. */
  oldestWaitingSeconds: number | null;
  /** Items kept as failed. */
  failed: number;
};

const WAITING =
  't."failed_at" IS NULL AND t."claimed_at" IS NULL AND t."available_at" <= :now';
const RUNNING =
  't."failed_at" IS NULL AND t."claimed_at" IS NOT NULL AND t."lease_expires_at" > :now';

type ReportRow = {
  queue: string;
  waiting: string;
  running: string;
  oldest: Date | null;
  failed: string;
};

/** Whether a claim made at `at` or before is still held, by a live worker or not. */
export const holdsClaimFrom = async (args: { at: Date }): Promise<boolean> => {
  const held = await db.QueueItem.count({
    where: { claimedAt: { [Op.lte]: args.at }, failedAt: null },
  });
  return held > 0;
};

/** One report per registered queue, or per queue given, ordered by name. */
export const queueStats = async (args?: {
  queues?: Queue[];
  now?: Date;
}): Promise<QueueReport[]> => {
  const now = args?.now ?? new Date();
  const queues =
    args?.queues ??
    registeredConsumers().map(({ queue }) => {
      return queue;
    });
  const names = queues.map((queue) => {
    return queue.name;
  });
  const [rows] = await db.sequelize.query(
    `SELECT q.name AS queue,
            COUNT(*) FILTER (WHERE ${WAITING}) AS waiting,
            COUNT(*) FILTER (WHERE ${RUNNING}) AS running,
            MIN(t."available_at") FILTER (WHERE ${WAITING}) AS oldest,
            COUNT(t."failed_at") AS failed
       FROM unnest(ARRAY[:names]::text[]) AS q(name)
       LEFT JOIN "queue_items" t ON t."queue" = q.name
      GROUP BY q.name
      ORDER BY q.name`,
    { replacements: { names, now } }
  );
  return (rows as ReportRow[]).map((row) => {
    return {
      queue: row.queue,
      waiting: Number(row.waiting),
      running: Number(row.running),
      oldestWaitingSeconds: row.oldest
        ? (now.getTime() - new Date(row.oldest).getTime()) / 1000
        : null,
      failed: Number(row.failed),
    };
  });
};

/**
 * Waiting and running items per value of `by`, SQL over the item `t` and the
 * queue's `join`; values with neither are left out. `where` narrows it, its
 * placeholders filled from `replacements`.
 */
export const queueStatsBy = async (args: {
  queue: Queue;
  by: string;
  where?: string;
  replacements?: Record<string, unknown>;
  now: Date;
}): Promise<Array<{ value: string; waiting: number; running: number }>> => {
  const [rows] = await db.sequelize.query(
    `SELECT ${args.by} AS value,
            COUNT(*) FILTER (WHERE ${WAITING}) AS waiting,
            COUNT(*) FILTER (WHERE ${RUNNING}) AS running
       FROM "queue_items" t
       ${args.queue.join ?? ''}
      WHERE t."queue" = :queue
        AND ((${WAITING}) OR (${RUNNING}))
        AND ${args.by} IS NOT NULL
        ${args.where ? `AND (${args.where})` : ''}
      GROUP BY 1
      ORDER BY 1`,
    {
      replacements: {
        ...args.replacements,
        queue: args.queue.name,
        now: args.now,
      },
    }
  );
  return (
    rows as Array<{ value: string; waiting: string; running: string }>
  ).map((row) => {
    return {
      value: row.value,
      waiting: Number(row.waiting),
      running: Number(row.running),
    };
  });
};

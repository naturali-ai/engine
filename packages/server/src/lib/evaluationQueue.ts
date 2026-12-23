/**
 * The eval item queue (the evaluations module doc).
 *
 * An async run enqueues one item per dataset item on the internal queue
 * (`lib/queue`), grouped by run. At-least-once delivery needs no extra
 * bookkeeping: writing a result is idempotent on the unique
 * `(eval_run_id, dataset_item_id)` index.
 */
import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { durationFromEnv } from './leases';
import {
  countItems,
  discardItems,
  enqueueMany,
  HELD_UNTIL,
  type Queue,
  type QueueItem,
  releaseHeldItems,
} from './queue';

const log = createDebug('naturali-engine:evaluations');

const DEFAULT_LEASE_TTL_MS = 300_000;

/**
 * How long a stopped worker keeps an item before it is redelivered, and the
 * wait after an item threw. Generous by default (5 min): an item is a real
 * agent generation, billed again when it is repeated.
 */
export const evalTaskLeaseTtlMs = (): number => {
  return durationFromEnv({
    name: 'EVAL_TASK_LEASE_TTL_MS',
    fallbackMs: DEFAULT_LEASE_TTL_MS,
  });
};

export type EvalItemTask = {
  publicId: string;
  evalRunId: number;
  datasetItemId: number;
  attempts: number;
};

export const toEvalItemTask = (item: QueueItem): EvalItemTask => {
  return {
    publicId: item.publicId,
    evalRunId: Number(item.group),
    datasetItemId: Number(item.payload.datasetItemId),
    attempts: item.attempts,
  };
};

/**
 * A paused project's items wait, unclaimed, for the resume, so its runs
 * continue where they stopped. An item is delivered until it is recorded: an
 * item's own failure is its result, so only an infrastructure error repeats it.
 */
export const evalQueue = {
  name: 'eval_items',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: evalTaskLeaseTtlMs,
  join: `LEFT JOIN "eval_runs" r ON r."id" = t."group_key"::integer
         LEFT JOIN "evals" e ON e."id" = r."eval_id"
         LEFT JOIN "projects" p ON p."id" = e."project_id"`,
  due: 'p."paused_at" IS NULL',
} satisfies Queue;

/**
 * Enqueues one task per item for a run. The dedupe key makes a retried enqueue
 * a no-op, so a run cannot fan one item out to two workers.
 */
export const enqueueEvalItemTasks = async (args: {
  evalRunId: number;
  datasetItemIds: number[];
  /**
   * `held`: only the first task is due, and the rest wait for
   * {@link releaseHeldEvalItemTasks} — a run with probes grades them on its
   * first task before any other item may start. `due`: every task is due.
   */
  start: 'held' | 'due';
  /** The run's own write. */
  transaction: Transaction;
}): Promise<void> => {
  log(
    'enqueueEvalItemTasks: evalRunId=%d items=%d start=%s',
    args.evalRunId,
    args.datasetItemIds.length,
    args.start
  );
  await enqueueMany({
    queue: evalQueue,
    items: args.datasetItemIds.map((datasetItemId, index) => {
      return {
        payload: { datasetItemId },
        group: String(args.evalRunId),
        dedupeKey: `${args.evalRunId}:${datasetItemId}`,
        ...(args.start === 'held' && index > 0 && { availableAt: HELD_UNTIL }),
      };
    }),
    transaction: args.transaction,
  });
};

/**
 * Makes a run's held tasks due, once its probes held. A held task counts as
 * pending, so the run cannot settle while they wait.
 */
export const releaseHeldEvalItemTasks = async (args: {
  evalRunId: number;
}): Promise<void> => {
  await releaseHeldItems({ queue: evalQueue, group: String(args.evalRunId) });
};

/** How many tasks a run still has outstanding — 0 means it is ready to finalize. */
export const countPendingEvalItemTasks = async (args: {
  evalRunId: number;
}): Promise<number> => {
  return countItems({ queue: evalQueue, group: String(args.evalRunId) });
};

/**
 * Drops every outstanding task for a run. Used by cancel: a cancelled run must
 * stop consuming provider budget on the next tick, and its already-written
 * results stay exactly as they are.
 */
export const discardEvalItemTasks = async (args: {
  evalRunId: number;
}): Promise<number> => {
  return discardItems({ queue: evalQueue, groups: [String(args.evalRunId)] });
};

/**
 * Drops the outstanding tasks of the evals about to be deleted. A due task
 * would find its run gone and end; a held one would never come due.
 */
export const discardTasksOfEvals = async (args: {
  evals: { id: number } | { datasetId: number } | { projectId: number };
  transaction: Transaction;
}): Promise<void> => {
  const { transaction } = args;
  const runs = await db.EvalRun.findAll({
    attributes: ['id'],
    include: [
      { model: db.Eval, as: 'eval', attributes: [], where: args.evals },
    ],
    transaction,
  });
  await discardItems({
    queue: evalQueue,
    groups: runs.map((run) => {
      return String(run.id);
    }),
    transaction,
  });
};

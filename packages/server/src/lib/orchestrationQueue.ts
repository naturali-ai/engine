import createDebug from 'debug';

import { taskLeaseTtlMs } from './orchestration-queue-drivers/config';
import {
  isRunTaskKind,
  type RunTaskKind,
} from './orchestration-queue-drivers/types';
import { recordClaimLatency } from './orchestrationQueueMetrics';
import {
  claimItems,
  completeItem,
  enqueue,
  type Queue,
  type QueueClaim,
  type QueueItem,
  renewLease,
  retryItem,
} from './queue';

const log = createDebug('naturali-engine:orchestrations');

/** A run task of the Postgres driver; its `id` is what the driver settles by. */
export type RunTask = QueueClaim & {
  publicId: string;
  orchestrationRunId: number;
  kind: RunTaskKind;
};

export const toRunTask = (item: QueueItem): RunTask => {
  const { kind } = item.payload;
  if (!isRunTaskKind(kind)) {
    throw new Error(`Run task ${item.publicId} has no known kind.`);
  }
  return {
    id: item.id,
    publicId: item.publicId,
    orchestrationRunId: Number(item.group),
    kind,
    attempts: item.attempts,
  };
};

/**
 * The Postgres driver's queue. A project's `max_concurrent_runs` caps how many
 * of its runs are driven at once: tasks past it stay queued, and a parked run,
 * which holds no task, takes no slot. A task whose drive threw is delivered
 * again one lease later, without end: what a run may retry is settled on the
 * run.
 */
export const orchestrationQueue = {
  name: 'orchestration_runs',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: taskLeaseTtlMs,
  join: `LEFT JOIN "orchestration_runs" r ON r."id" = t."group_key"::integer
         LEFT JOIN "projects" p ON p."id" = r."project_id"`,
  cap: {
    key: 'p."id"',
    limit: 'p."max_concurrent_runs"',
    slot: 't."group_key"',
    lock: 'projectConcurrency',
  },
  onClaimed: ({ at, waitedMs }) => {
    recordClaimLatency({ at, latencyMs: waitedMs });
  },
} satisfies Queue;

/** Enqueues a task for a run, claimable at `availableAt` or immediately. */
export const enqueueRunTask = async (args: {
  orchestrationRunId: number;
  kind: RunTaskKind;
  availableAt?: Date;
}): Promise<{ id: number | null }> => {
  log(
    'enqueueRunTask: orchestrationRunId=%d kind=%s',
    args.orchestrationRunId,
    args.kind
  );
  return enqueue({
    queue: orchestrationQueue,
    group: String(args.orchestrationRunId),
    payload: { kind: args.kind },
    availableAt: args.availableAt,
  });
};

export const claimRunTasks = async (args: {
  limit: number;
  now?: Date;
}): Promise<RunTask[]> => {
  const items = await claimItems({ queue: orchestrationQueue, ...args });
  return items.map(toRunTask);
};

/** Acknowledges a claimed task as done; a no-op once another worker claimed it. */
export const ackRunTask = async (task: QueueClaim): Promise<void> => {
  await completeItem({ item: task });
};

/** Pushes a claimed task's lease out by another full TTL. */
export const extendRunTaskLease = async (args: {
  task: QueueClaim;
  now?: Date;
}): Promise<void> => {
  await renewLease({
    queue: orchestrationQueue,
    item: args.task,
    now: args.now,
  });
};

/** Releases a claimed task, claimable again at `availableAt`. */
export const retryRunTask = async (
  args: QueueClaim & { availableAt: Date }
): Promise<void> => {
  await retryItem({ item: args, availableAt: args.availableAt });
};

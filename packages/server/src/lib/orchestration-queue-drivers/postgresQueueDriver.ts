import {
  ackRunTask,
  claimRunTasks,
  enqueueRunTask,
  extendRunTaskLease,
  retryRunTask,
  type RunTask,
} from '../orchestrationQueue';
import { getPostgresQueueStats } from '../orchestrationQueueStats';
import type { ClaimedTask, OrchestrationQueueDriver } from './types';

const toClaimedTask = (task: RunTask): ClaimedTask => {
  return {
    id: task.publicId,
    handle: String(task.id),
    orchestrationRunId: task.orchestrationRunId,
    kind: task.kind,
    attempts: task.attempts,
  };
};

/** The claim a delivery settles by: its row, fenced by its delivery count. */
const claimOf = (task: ClaimedTask) => {
  return { id: Number(task.handle), attempts: task.attempts };
};

/**
 * The default driver: the engine's internal queue (`lib/queue`). It requires no
 * infrastructure beyond the database the server already needs, and it is the
 * only driver that can honour a project's `max_concurrent_runs`, which it
 * evaluates in the transaction that leases the task.
 */
export const postgresQueueDriver: OrchestrationQueueDriver = {
  name: 'postgres',
  enforcesProjectConcurrency: true,

  enqueue: async (args) => {
    await enqueueRunTask(args);
  },

  claim: async (args) => {
    const tasks = await claimRunTasks(args);
    return tasks.map(toClaimedTask);
  },

  ack: async (args) => {
    await ackRunTask(claimOf(args.task));
  },

  extendLease: async (args) => {
    await extendRunTaskLease({ task: claimOf(args.task), now: args.now });
  },

  retry: async (args) => {
    await retryRunTask({
      ...claimOf(args.task),
      availableAt: args.availableAt,
    });
  },

  stats: async (args) => {
    return getPostgresQueueStats(args);
  },
};

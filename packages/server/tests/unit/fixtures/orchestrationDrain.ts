import { db } from 'src/db';
import { drainQueueOnce } from 'src/lib/orchestrationWorker';

import { pollUntil } from './poll';

/**
 * A sweep (`wakeDueRuns`, `reapOrphanedRuns`) enqueues its task detached from
 * the claim, so the drain waits for the task row rather than racing it: a
 * drain that runs first finds nothing, and the late task leaks into the next
 * test's drain.
 */
export const drainOnceEnqueued = async (args: {
  orchestrationRunId: number;
}) => {
  await pollUntil({
    read: () => {
      return db.OrchestrationRunTask.count({
        where: { orchestrationRunId: args.orchestrationRunId },
      });
    },
    done: (tasks) => {
      return tasks > 0;
    },
  });
  expect(await drainQueueOnce()).toBe(1);
};

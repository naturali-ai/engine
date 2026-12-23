import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { orchestrationQueue } from 'src/lib/orchestrationQueue';
import { drainQueue } from 'src/lib/queue';
import { taskDeadlineQueue } from 'src/lib/tasksDeadlines';
import { taskDispatchQueue, taskRunWaitQueue } from 'src/lib/tasksQueue';

import { pollUntil } from './poll';

const AUTOMATION_QUEUES = [
  taskDispatchQueue,
  taskRunWaitQueue,
  orchestrationQueue,
];

/**
 * Drains the task and orchestration queues until nothing is due or running,
 * transitively: routing an outcome can enter another automated state. A backoff
 * and a run parked or asleep are not due.
 */
export const flushTaskAutomations = async (): Promise<void> => {
  await pollUntil({
    read: async () => {
      for (const queue of AUTOMATION_QUEUES) await drainQueue({ queue });
      return db.QueueItem.count({
        where: {
          queue: AUTOMATION_QUEUES.map((queue) => {
            return queue.name;
          }),
          failedAt: null,
          [Op.or]: [
            { claimedAt: { [Op.ne]: null } },
            { availableAt: { [Op.lte]: new Date() } },
          ],
        },
      });
    },
    done: (outstanding) => {
      return outstanding === 0;
    },
  });
};

/** Passes the deadlines due at `now`. */
export const passDueDeadlines = async (args: { now: Date }): Promise<void> => {
  await drainQueue({ queue: taskDeadlineQueue, now: args.now });
};

/** The items a task's dispatches hold on the queue. */
export const taskDispatchItems = async (
  taskId: string
): Promise<InstanceType<typeof db.QueueItem>[]> => {
  const task = await db.Task.findOne({
    where: { publicId: taskId },
    rejectOnEmpty: true,
  });
  return db.QueueItem.findAll({
    where: { queue: taskDispatchQueue.name, groupKey: String(task.id) },
  });
};

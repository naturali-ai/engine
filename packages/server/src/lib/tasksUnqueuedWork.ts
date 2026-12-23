/**
 * Queues what a task owes with no item on the internal queue naming it: work
 * begun, and deadlines set, by a process running the previous release while
 * this one deploys. Each sweep enqueues; the queue claims and runs.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { Sweep } from './scheduler';
import type { ActiveDispatch } from './tasks';
import { scheduleTaskDeadlines } from './tasksDeadlines';
import {
  kickTaskDispatches,
  replaceTaskDispatch,
  RUN_SETTLED_STATUSES,
  waitForRun,
} from './tasksQueue';
import { NO_RESUMER } from './tasksResumer';
import { interruptionGraceMs, settleableAt } from './tasksToolInterruption';

const log = createDebug('naturali-engine:tasks');

const BATCH = 20;

/** Past it, a deadline's own item has run if there was one. */
const OVERDUE_MS = 30_000;

type TaskRow = InstanceType<typeof db.Task>;

const queueRunOutcome = async (args: {
  task: TaskRow;
  dispatch: ActiveDispatch;
  settledBefore: Date;
}): Promise<boolean> => {
  const { dispatch, task } = args;
  if (!dispatch.id) return false;
  const run = await db.OrchestrationRun.findOne({
    where: {
      publicId: dispatch.id,
      status: [...RUN_SETTLED_STATUSES],
      completedAt: { [Op.lte]: args.settledBefore },
    },
    attributes: ['id'],
  });
  if (!run) return false;
  await waitForRun({
    wait: {
      taskId: task.publicId,
      stateName: task.state,
      token: task.enteredStateAt.getTime(),
      attempt: dispatch.attempt ?? 1,
      runId: dispatch.id,
      resumedBy: NO_RESUMER,
      causationChain: [],
      handedOff: true,
    },
  });
  return true;
};

const queueToolCall = async (args: {
  task: TaskRow;
  dispatch: ActiveDispatch;
  now: Date;
}): Promise<boolean> => {
  const { dispatch, now, task } = args;
  // A call an item already names is settled by it, on time.
  if (settleableAt(dispatch.started_at) + OVERDUE_MS > now.getTime()) {
    return false;
  }
  const queued = await db.sequelize.transaction(async (transaction) => {
    await task.reload({ transaction, lock: transaction.LOCK.UPDATE });
    if (task.activeDispatch?.started_at !== dispatch.started_at) return false;
    await replaceTaskDispatch({
      task,
      attempt: dispatch.attempt ?? 1,
      resumedBy: NO_RESUMER,
      transaction,
    });
    return true;
  });
  if (queued) kickTaskDispatches();
  return queued;
};

/**
 * Queues the outcome of a dispatch that has read `running` past the grace: its
 * settled run, or its interrupted tool call. Answers how many it queued.
 */
export const queueUnheardDispatches: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  const settledBefore = new Date(now.getTime() - interruptionGraceMs());
  const tasks = await db.Task.findAll({
    where: {
      status: 'open',
      automationStatus: 'running',
      enteredStateAt: { [Op.lte]: settledBefore },
    },
    attributes: ['id', 'publicId', 'state', 'enteredStateAt', 'activeDispatch'],
  });
  let queued = 0;
  for (const task of tasks) {
    const dispatch = task.activeDispatch as ActiveDispatch | null;
    if (dispatch?.status !== 'running') continue;
    const found =
      dispatch.kind === 'orchestration_run'
        ? await queueRunOutcome({ task, dispatch, settledBefore })
        : dispatch.kind === 'tool_call' &&
          (await queueToolCall({ task, dispatch, now }));
    if (found) queued += 1;
  }
  if (queued > 0) log('queueUnheardDispatches: queued=%d', queued);
  return queued;
};

/** Queues the overdue deadlines no item named. */
export const queueOverdueDeadlines: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  const overdue = { [Op.lte]: new Date(now.getTime() - OVERDUE_MS) };
  const tasks = await db.Task.findAll({
    where: {
      status: 'open',
      [Op.or]: [{ stallDeadlineAt: overdue }, { holdUntil: overdue }],
    },
    limit: BATCH,
  });
  for (const task of tasks) {
    await db.sequelize.transaction(async (transaction) => {
      await task.reload({ transaction, lock: transaction.LOCK.UPDATE });
      await scheduleTaskDeadlines({ task, transaction });
    });
  }
  return tasks.length;
};

import { db } from 'src/db';

import type { Transaction } from './dbTransaction';

/**
 * Row-level helpers every step of a task's automation shares, so each reads and
 * writes the dispatch state under one staleness rule.
 */
export type TaskWithWorkflow = InstanceType<(typeof db)['Task']> & {
  project?: InstanceType<(typeof db)['Project']>;
  workflow?: InstanceType<(typeof db)['Workflow']>;
};

export const loadTask = async (
  id: string
): Promise<TaskWithWorkflow | null> => {
  return db.Task.findOne({
    where: { publicId: id },
    include: [
      { model: db.Project, as: 'project' },
      { model: db.Workflow, as: 'workflow' },
    ],
  }) as Promise<TaskWithWorkflow | null>;
};

/** Whether the task is still parked in the state whose automation we launched. */
export const isStale = (args: {
  task: TaskWithWorkflow | null;
  stateName: string;
  token: number;
}): boolean => {
  if (!args.task) return true;
  if (args.task.state !== args.stateName) return true;
  const enteredAt = args.task.enteredStateAt as Date;
  return enteredAt.getTime() !== args.token;
};

// Locks the row, re-runs `guard` against the locked read and only then writes,
// all in one transaction — so no concurrent `transitionTask` can commit between
// the check and the write. Returns `null` when the guard rejected. `mutate` may
// queue work with the transaction it receives, committed with the write.
export const applyLocked = async (args: {
  taskPublicId: string;
  guard: (task: TaskWithWorkflow) => boolean;
  mutate: (task: TaskWithWorkflow, transaction: Transaction) => unknown;
  /** Stores the write's event, in its transaction. */
  announce?: (written: {
    task: TaskWithWorkflow;
    transaction: Transaction;
  }) => Promise<void>;
}): Promise<TaskWithWorkflow | null> => {
  return db.sequelize.transaction(async (t) => {
    const task = (await db.Task.findOne({
      where: { publicId: args.taskPublicId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    })) as TaskWithWorkflow | null;
    if (!task || !args.guard(task)) return null;
    await args.mutate(task, t);
    await task.save({ transaction: t });
    await args.announce?.({ task, transaction: t });
    return task;
  });
};

/** Guards a write on the task still sitting in the state we dispatched from. */
export const stillInState = (args: {
  stateName: string;
  token: number;
}): ((task: TaskWithWorkflow) => boolean) => {
  return (task) => {
    return !isStale({ task, stateName: args.stateName, token: args.token });
  };
};

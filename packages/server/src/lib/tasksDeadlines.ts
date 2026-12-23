/**
 * A task's deadlines as items of the internal queue: when its state counts as
 * stalled, and when its hold passes. The columns say what the deadline is; an
 * item naming another instant does nothing. What runs them is in
 * `tasksWorker.ts`.
 */
import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { discardItems, enqueue, type Queue } from './queue';
import { emitTaskEvent } from './taskEvents';
import { presentTask, taskIncludes, type TaskInstance } from './tasks';

const log = createDebug('naturali-engine:tasks');

const LEASE_TTL_MS = 60_000;

/** Repeats a deadline until it passes: none is dropped. */
export const taskDeadlineQueue = {
  name: 'task_deadlines',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return LEASE_TTL_MS;
  },
} satisfies Queue;

type TaskRow = InstanceType<typeof db.Task>;

const DEADLINES = {
  stall: (task: TaskRow) => {
    return task.stallDeadlineAt;
  },
  hold: (task: TaskRow) => {
    return task.holdUntil;
  },
};

type DeadlineKind = keyof typeof DEADLINES;

const KINDS: DeadlineKind[] = ['stall', 'hold'];

const deadlineGroups = (taskId: number): string[] => {
  return KINDS.map((kind) => {
    return `${taskId}:${kind}`;
  });
};

export const discardTaskDeadlines = async (args: {
  taskIds: number[];
  transaction: Transaction;
}): Promise<void> => {
  await discardItems({
    queue: taskDeadlineQueue,
    groups: args.taskIds.flatMap(deadlineGroups),
    transaction: args.transaction,
  });
};

/**
 * Leaves the queue holding exactly the deadlines the row states. Every write of
 * `stallDeadlineAt` or `holdUntil` calls it, in the same transaction
 * (`tests/harness/taskQueues.test.mjs`).
 */
export const scheduleTaskDeadlines = async (args: {
  task: TaskRow;
  transaction: Transaction;
}): Promise<void> => {
  const { task, transaction } = args;
  const taskId = task.id as number;
  await discardTaskDeadlines({ taskIds: [taskId], transaction });
  if (task.status !== 'open') return;
  for (const kind of KINDS) {
    const at = DEADLINES[kind](task);
    if (!at) continue;
    await enqueue({
      queue: taskDeadlineQueue,
      group: `${taskId}:${kind}`,
      payload: { kind, taskId, at: at.toISOString() },
      availableAt: at,
      transaction,
    });
  }
};

const loadForEvent = async (args: {
  taskId: number;
  transaction: Transaction;
}): Promise<TaskInstance> => {
  return db.Task.findByPk(args.taskId, {
    include: taskIncludes(),
    transaction: args.transaction,
    rejectOnEmpty: true,
  });
};

type Due = { taskId: number; at: Date };

/**
 * Emits `tasks.stalled`, spending the deadline so it fires once per stall. An
 * event, not a transition: routing on it is the author's choice, and the next
 * move arms the deadline of the state it enters.
 */
const passStallDeadline = async ({ taskId, at }: Due): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    const [spent] = await db.Task.update(
      { stallDeadlineAt: null },
      {
        where: { id: taskId, status: 'open', stallDeadlineAt: at },
        transaction,
      }
    );
    if (spent === 0) return;
    const task = await loadForEvent({ taskId, transaction });
    await emitTaskEvent({
      type: 'tasks.stalled',
      projectId: task.projectId,
      task: await presentTask({ task, transaction }),
      transaction,
    });
    log('passStallDeadline: emitted tasks.stalled task=%s', task.publicId);
  });
};

/**
 * Clears a passed hold and emits `tasks.hold_cleared`. Readiness reads the hold
 * against the clock, so the task is ready before this runs.
 */
const passHold = async ({ taskId, at }: Due): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    const held = await db.Task.findByPk(taskId, {
      attributes: ['holdReason'],
      transaction,
    });
    const [cleared] = await db.Task.update(
      { holdUntil: null, holdReason: null },
      { where: { id: taskId, status: 'open', holdUntil: at }, transaction }
    );
    if (cleared === 0) return;
    const task = await loadForEvent({ taskId, transaction });
    await emitTaskEvent({
      type: 'tasks.hold_cleared',
      projectId: task.projectId,
      task: await presentTask({ task, transaction }),
      facts: { cleared_hold: { until: at, reason: held?.holdReason ?? null } },
      transaction,
    });
    log('passHold: emitted tasks.hold_cleared task=%s', task.publicId);
  });
};

/** Runs the deadline an item names. */
export const passTaskDeadline = async (args: {
  payload: Record<string, unknown>;
}): Promise<void> => {
  const { payload } = args;
  const due = {
    taskId: Number(payload.taskId),
    at: new Date(String(payload.at)),
  };
  await (payload.kind === 'hold' ? passHold(due) : passStallDeadline(due));
};

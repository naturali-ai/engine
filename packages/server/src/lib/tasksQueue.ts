/**
 * What a task keeps on the internal queue (`lib/queue`): the dispatch its state
 * owes, and the wait for the run a dispatch started. What runs them is in
 * `tasksWorker.ts`.
 *
 * An item names one visit of a state (`stateName` and `token`, the instant the
 * task entered it) and one attempt, so an item the task has moved past does
 * nothing.
 */
import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { onCommitted } from './eventBus';
import { currentCausationChain } from './eventCausation';
import type { MappedOrchestrationRun } from './orchestrations';
import { isPlainObject } from './plainObject';
import {
  discardItems,
  enqueue,
  HELD_UNTIL,
  kickQueue,
  type Queue,
  releaseHeldItems,
} from './queue';
import { stableDigest } from './stableDigest';
import { readResumer, type Resumer } from './tasksResumer';
import type { WorkflowState } from './workflowsTypes';

const log = createDebug('naturali-engine:tasks');

const LEASE_TTL_MS = 60_000;

const leaseTtlMs = () => {
  return LEASE_TTL_MS;
};

/**
 * A redelivered dispatch reads how far the attempt got off the task, so
 * repeating an interrupted item never starts its work twice.
 */
export const taskDispatchQueue = {
  name: 'task_dispatches',
  attempts: 5,
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

/** Items grouped by the run they wait for, held until it comes to rest. */
export const taskRunWaitQueue = {
  name: 'task_run_waits',
  attempts: 5,
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

/**
 * What the visit's first attempt resolved, for the ones after it: a retry runs
 * with the input the visit began with.
 */
export type DispatchSnapshot = {
  inputs: Record<string, unknown>;
  context: Record<string, unknown>;
};

/** A task's `tool_context`, as an item may name it: never its values. */
export const toolContextDigest = (
  toolContext: Record<string, string> | null
): string => {
  return stableDigest(toolContext);
};

export type DispatchPayload = {
  taskId: string;
  stateName: string;
  token: number;
  attempt: number;
  /**
   * The run an orchestration dispatch creates. Fixed with the item, so a
   * redelivery finds the run instead of starting another.
   */
  runId: string;
  /** Whoever resumed the dispatch, whose grant holds the task's authority. */
  resumedBy: Resumer;
  snapshot?: DispatchSnapshot;
  /** The `tool_context` the visit runs with; absent before its first attempt. */
  toolContextDigest?: string;
  /** The event triggers behind the work (`eventCausation.ts`). */
  causationChain: string[];
};

export type RunWaitPayload = DispatchPayload & {
  /** The run once parked on outside input, so its outcome is not retried. */
  handedOff: boolean;
};

const readSnapshot = (value: unknown): DispatchSnapshot | undefined => {
  if (!isPlainObject(value)) return undefined;
  const { inputs, context } = value;
  if (!isPlainObject(inputs) || !isPlainObject(context)) return undefined;
  return { inputs, context };
};

export const readDispatchPayload = (
  payload: Record<string, unknown>
): DispatchPayload => {
  return {
    taskId: String(payload.taskId),
    stateName: String(payload.stateName),
    token: Number(payload.token),
    attempt: Number(payload.attempt),
    runId: String(payload.runId),
    resumedBy: readResumer(payload.resumedBy),
    snapshot: readSnapshot(payload.snapshot),
    toolContextDigest:
      typeof payload.toolContextDigest === 'string'
        ? payload.toolContextDigest
        : undefined,
    causationChain: Array.isArray(payload.causationChain)
      ? payload.causationChain.map(String)
      : [],
  };
};

export const readRunWaitPayload = (
  payload: Record<string, unknown>
): RunWaitPayload => {
  return {
    ...readDispatchPayload(payload),
    handedOff: payload.handedOff === true,
  };
};

type TaskRow = InstanceType<typeof db.Task>;

const dispatchGroup = (task: TaskRow): string => {
  return String(task.id);
};

/** Drops what the task's state still owes: its dispatch, or the next attempt. */
export const discardTaskDispatch = async (args: {
  taskIds: number[];
  transaction: Transaction;
}): Promise<void> => {
  await discardItems({
    queue: taskDispatchQueue,
    groups: args.taskIds.map(String),
    transaction: args.transaction,
  });
};

/** Makes `attempt` the one dispatch the task owes, from `availableAt`. */
export const replaceTaskDispatch = async (args: {
  task: TaskRow;
  attempt: number;
  resumedBy: Resumer;
  snapshot?: DispatchSnapshot;
  toolContextDigest?: string;
  availableAt?: Date;
  transaction: Transaction;
}): Promise<void> => {
  const { task, attempt, transaction } = args;
  const token = task.enteredStateAt.getTime();
  log('replaceTaskDispatch: task=%s attempt=%d', task.publicId, attempt);
  await discardTaskDispatch({ taskIds: [task.id as number], transaction });
  const payload: DispatchPayload = {
    taskId: task.publicId,
    stateName: task.state,
    token,
    attempt,
    runId: generatePublicId(PUBLIC_ID_PREFIXES.orchestrationRun),
    resumedBy: args.resumedBy,
    snapshot: args.snapshot,
    toolContextDigest: args.toolContextDigest,
    causationChain: [...currentCausationChain()],
  };
  await enqueue({
    queue: taskDispatchQueue,
    group: dispatchGroup(task),
    dedupeKey: `${task.publicId}:${token}:${attempt}`,
    payload,
    availableAt: args.availableAt,
    transaction,
  });
};

/**
 * Leaves the task owing the dispatch of the state it just entered, or none: a
 * `human` state and one with no `on_enter` dispatch nothing.
 */
export const enqueueStateDispatch = async (args: {
  task: TaskRow;
  state: WorkflowState | undefined;
  resumedBy: Resumer;
  transaction: Transaction;
}): Promise<void> => {
  const { state, task, transaction } = args;
  if (!state?.onEnter || state.kind === 'human') {
    await discardTaskDispatch({ taskIds: [task.id as number], transaction });
    return;
  }
  await replaceTaskDispatch({ ...args, attempt: 1 });
};

/** Runs what is due now rather than at the next tick; call it once committed. */
export const kickTaskDispatches = (): void => {
  kickQueue({ queue: taskDispatchQueue });
};

export const NON_SUCCESS_TERMINAL_STATUSES: ReadonlySet<
  MappedOrchestrationRun['status']
> = new Set(['failed', 'cancelled', 'expired']);

/**
 * The statuses a task-dispatched run is settled in: the only ones its task
 * routes on. Any other status, `awaiting_input` included, is a run still
 * owed an outcome, so a status added later waits rather than routes.
 */
export const RUN_SETTLED_STATUSES: ReadonlySet<
  MappedOrchestrationRun['status']
> = new Set(['completed', ...NON_SUCCESS_TERMINAL_STATUSES]);

/**
 * Leaves one item waiting for the run, due once it rests. The run's row is
 * locked first: a rest written before is seen here, and one written after finds
 * the item to release.
 */
export const waitForRun = async (args: {
  wait: RunWaitPayload;
}): Promise<void> => {
  const { wait } = args;
  const settled = await db.sequelize.transaction(async (transaction) => {
    const run = await db.OrchestrationRun.findOne({
      where: { publicId: wait.runId },
      attributes: ['id', 'status'],
      transaction,
      lock: transaction.LOCK.SHARE,
      rejectOnEmpty: true,
    });
    const group = String(run.id);
    const isSettled = RUN_SETTLED_STATUSES.has(run.status);
    await discardItems({
      queue: taskRunWaitQueue,
      groups: [group],
      transaction,
    });
    await enqueue({
      queue: taskRunWaitQueue,
      group,
      payload: {
        ...wait,
        handedOff: wait.handedOff || run.status === 'awaiting_input',
      },
      ...(isSettled ? {} : { availableAt: HELD_UNTIL }),
      transaction,
    });
    return isSettled;
  });
  if (settled) kickQueue({ queue: taskRunWaitQueue });
};

/** Makes due the item waiting for the run, with the write that ends its wait. */
export const releaseRunWaits = async (args: {
  runDbId: number;
  transaction: Transaction;
}): Promise<number> => {
  return releaseHeldItems({
    queue: taskRunWaitQueue,
    group: String(args.runDbId),
    transaction: args.transaction,
  });
};

/**
 * The one write that brings a run to rest: settled, or parked on outside input.
 * It commits together with the release of the task waiting for the run, so no
 * rest is missed (`tests/harness/taskQueues.test.mjs`).
 */
export const writeRunAtRest = async <T>(args: {
  runDbId: number;
  write: (transaction: Transaction) => Promise<T>;
  /** The transaction to join; one of its own when absent. */
  transaction?: Transaction;
}): Promise<T> => {
  const { runDbId } = args;
  const rest = async (transaction: Transaction): Promise<T> => {
    const written = await args.write(transaction);
    const released = await releaseRunWaits({ runDbId, transaction });
    if (released > 0) {
      onCommitted({
        transaction,
        run: () => {
          kickQueue({ queue: taskRunWaitQueue });
        },
      });
    }
    return written;
  };
  return args.transaction
    ? rest(args.transaction)
    : db.sequelize.transaction(rest);
};

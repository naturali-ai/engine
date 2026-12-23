import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { assertProjectAcceptsWork } from './projectPause';
import { emitTaskEvent } from './taskEvents';
import {
  findTaskInstance,
  type MappedTask,
  presentTask,
  stateByName,
} from './tasks';
import {
  isBackingOff,
  isTaskPaused,
  PAUSED_AUTOMATION_STATUS,
  type TaskPauseOrigin,
} from './tasksPause';
import {
  discardTaskDispatch,
  enqueueStateDispatch,
  kickTaskDispatches,
} from './tasksQueue';
import { storedResumer } from './tasksResumer';
import { resolveTaskDefinition } from './taskWorkflowDefinition';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:tasks');

/**
 * The two operator actions behind a workflow instance's pause. Separate from
 * `tasksPause.ts` because they reach `tasks.ts`, which the automation runner is on
 * the other side of — the primitives stay importable from inside that cycle,
 * these stay reachable only from the routes.
 */

/** Runs `write` on the task's locked row: no move, begin or retry interleaves. */
const withLockedTask = <T>(args: {
  id: string;
  write: (args: {
    task: InstanceType<typeof db.Task>;
    transaction: Transaction;
  }) => Promise<T>;
}): Promise<T> => {
  return db.sequelize.transaction(async (transaction) => {
    const task = await db.Task.findOne({
      where: { publicId: args.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!task) {
      throw notFound({ noun: 'Task', id: args.id, code: 'TASK_NOT_FOUND' });
    }
    return args.write({ task, transaction });
  });
};

/** Stores the event of a pause or its lifting, and answers the task. */
const announcePause = async (args: {
  type: 'tasks.paused' | 'tasks.resumed';
  task: InstanceType<typeof db.Task>;
  transaction: Transaction;
}): Promise<MappedTask> => {
  const { task, transaction } = args;
  const mapped = await presentTask({ task, transaction });
  await emitTaskEvent({
    type: args.type,
    projectId: task.projectId,
    task: mapped,
    transaction,
  });
  return mapped;
};

/**
 * Pauses a task's automation: no state's `on_enter` dispatches and no retry
 * chain continues until it is resumed.
 *
 * A dispatch already in flight is deliberately left to finish — it is one
 * generation, tool call or run, the same bound an orchestration pause accepts
 * for the round in flight — and its outcome still routes, entering a state whose
 * own dispatch is then suppressed. A backoff between attempts is dropped, and
 * the dispatch recorded as suppressed: the resume starts it over.
 *
 * Idempotent: pausing an already-paused task answers with it unchanged, so a
 * reconciliation loop that pauses on every tick writes once.
 */
export const pauseTask = async (args: {
  id: string;
  reason?: string | null;
  /** Whose pause it is — see `TaskPauseOrigin`. */
  origin: TaskPauseOrigin;
}): Promise<MappedTask> => {
  log('pauseTask: id=%s', args.id);

  return withLockedTask({
    id: args.id,
    write: async ({ task, transaction }) => {
      if (task.status === 'closed') {
        throw new DomainError(
          'TASK_NOT_PAUSABLE',
          `Task '${args.id}' is closed and has no automation left to pause.`
        );
      }
      if (isTaskPaused(task)) return presentTask({ task, transaction });
      const backingOff = isBackingOff(task);
      if (backingOff) {
        await discardTaskDispatch({
          taskIds: [task.id as number],
          transaction,
        });
      }
      await task.update(
        {
          pauseRequestedAt: new Date(),
          pauseReason: args.reason ?? null,
          pausedByProject: args.origin === 'project',
          ...(backingOff
            ? {
                activeDispatch: null,
                automationStatus: PAUSED_AUTOMATION_STATUS,
              }
            : {}),
        },
        { transaction }
      );
      return announcePause({ type: 'tasks.paused', task, transaction });
    },
  });
};

const notPaused = (id: string) => {
  return new DomainError('TASK_NOT_PAUSED', `Task '${id}' is not paused.`);
};

/**
 * Lifts a task's pause and dispatches the state's `on_enter` when the pause
 * suppressed it — `automation_status: 'paused'` is the record that it never ran.
 * A state whose dispatch had already completed (or that declares none) is left
 * alone, so a resume never re-spends work the pause did not stop.
 *
 * The dispatch runs under the task's stored authority held to whoever resumed:
 * a resume decides whether the work runs, never widens what it may do.
 */
export const resumeTask = async (args: {
  id: string;
  authority: WorkAuthority | null;
}): Promise<MappedTask> => {
  log('resumeTask: id=%s', args.id);

  const task = await findTaskInstance({ id: args.id });
  if (!task) {
    throw notFound({ noun: 'Task', id: args.id, code: 'TASK_NOT_FOUND' });
  }
  if (!isTaskPaused(task)) throw notPaused(args.id);
  // The project's resume hands back every task its pause holds; lifting one
  // under it would restart the dispatch the project's pause suppressed.
  await assertProjectAcceptsWork({ projectId: task.projectId as number });

  const mapped = await withLockedTask({
    id: args.id,
    write: async ({ task: locked, transaction }) => {
      if (!isTaskPaused(locked)) throw notPaused(args.id);
      const suppressed = locked.automationStatus === PAUSED_AUTOMATION_STATUS;
      await locked.update(
        {
          pauseRequestedAt: null,
          pauseReason: null,
          pausedByProject: false,
          ...(suppressed ? { automationStatus: null } : {}),
        },
        { transaction }
      );
      if (suppressed) {
        const { states } = await resolveTaskDefinition({
          task: locked,
          workflow: task.workflow!,
        });
        await enqueueStateDispatch({
          task: locked,
          state: stateByName({ states, name: locked.state }),
          resumedBy: await storedResumer({
            authority: args.authority,
            projectId: locked.projectId,
          }),
          transaction,
        });
      }
      return announcePause({
        type: 'tasks.resumed',
        task: locked,
        transaction,
      });
    },
  });

  kickTaskDispatches();
  return mapped;
};

import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { resumedAuthority } from './authorityNarrowing';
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
import { resolveTaskDefinition } from './taskWorkflowDefinition';
import {
  parseWorkAuthority,
  storedAuthority,
  type WorkAuthority,
} from './workAuthority';

const log = createDebug('naturali-engine:tasks');

/**
 * The two operator actions behind a workflow instance's pause. Separate from
 * `tasksPause.ts` because they reach `tasks.ts`, which the automation runner is on
 * the other side of — the primitives stay importable from inside that cycle,
 * these stay reachable only from the routes.
 */

const notFoundTask = (id: string) => {
  return notFound({ noun: 'Task', id, code: 'TASK_NOT_FOUND' });
};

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
    if (!task) throw notFoundTask(args.id);
    return args.write({ task, transaction });
  });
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

  const paused = await withLockedTask({
    id: args.id,
    write: async ({ task, transaction }) => {
      if (task.status === 'closed') {
        throw new DomainError(
          'TASK_NOT_PAUSABLE',
          `Task '${args.id}' is closed and has no automation left to pause.`
        );
      }
      if (isTaskPaused(task)) return false;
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
      return true;
    },
  });

  const refreshed = await findTaskInstance({ id: args.id });
  if (!refreshed) throw notFoundTask(args.id);
  const mapped = await presentTask({ task: refreshed });
  if (!paused) return mapped;
  await emitTaskEvent({
    type: 'tasks.paused',
    projectId: refreshed.projectId,
    task: mapped,
  });
  return mapped;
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
  if (!task) throw notFoundTask(args.id);
  if (!isTaskPaused(task)) throw notPaused(args.id);
  // The project's resume hands back every task its pause holds; lifting one
  // under it would restart the dispatch the project's pause suppressed.
  await assertProjectAcceptsWork({ projectId: task.projectId as number });

  await withLockedTask({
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
      if (!suppressed) return;
      const { states } = await resolveTaskDefinition({
        task: locked,
        workflow: task.workflow!,
      });
      await enqueueStateDispatch({
        task: locked,
        state: stateByName({ states, name: locked.state }),
        authority: await storedAuthority({
          authority: resumedAuthority({
            stored: parseWorkAuthority(locked.authority),
            resumer: args.authority,
          }),
          projectId: locked.projectId,
        }),
        transaction,
      });
    },
  });

  const refreshed = await findTaskInstance({ id: args.id });
  const mapped = await presentTask({ task: refreshed! });
  await emitTaskEvent({
    type: 'tasks.resumed',
    projectId: task.projectId as number,
    task: mapped,
  });

  kickTaskDispatches();
  return mapped;
};

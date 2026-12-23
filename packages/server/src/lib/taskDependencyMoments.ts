import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import type { NaturaliEngineEvent } from './eventBus';
import { loggableError } from './loggableError';
import { buildTaskEvent, emitTaskEvent } from './taskEvents';
import {
  presentTask,
  taskIncludes,
  type TaskInstance,
  transitionTask,
} from './tasks';
import { resolveTaskDefinition } from './taskWorkflowDefinition';
import type { FireOnMoment } from './workflowsTypes';

const log = createDebug('naturali-engine:tasks');

/**
 * The dependency end whose close, removal or deletion made the moment: a task
 * with its state, or a decision with its status.
 */
export type DependencyMomentCause =
  { task_id: string; state: string } | { decision_id: string; status: string };

/** What a `fire_on` move records as its cause and how far its chain ran. */
export type DependencyFiring = {
  moment: FireOnMoment;
  cause: DependencyMomentCause;
  /** `automation_chain_depth` of the move that caused the moment. */
  chainDepth: number;
};

const MOMENT_EVENTS = {
  unblocked: { type: 'tasks.unblocked', fact: 'unblocked_by' },
  unheld: { type: 'tasks.unheld', fact: 'unheld_by' },
} as const satisfies Record<FireOnMoment, { type: string; fact: string }>;

const loadTask = async (id: number): Promise<TaskInstance | null> => {
  return (await db.Task.findByPk(id, {
    include: taskIncludes(),
  })) as TaskInstance | null;
};

/**
 * Fires the task's `fire_on` transition for the moment, if its state has one;
 * throws what the move refuses.
 */
const fireOn = async (args: {
  task: TaskInstance;
  firing: DependencyFiring;
}): Promise<void> => {
  const { task, firing } = args;
  const { transitions } = await resolveTaskDefinition({
    task,
    workflow: task.workflow!,
  });
  const transition = transitions.find((t) => {
    return t.fireOn === firing.moment && t.from.includes(task.state);
  });
  if (!transition) return;
  log(
    'fireOn: task=%s moment=%s transition=%s',
    task.publicId,
    firing.moment,
    transition.name
  );
  await transitionTask({
    id: task.publicId,
    transition: transition.name,
    principal: { kind: 'automation', id: null, actsFor: null },
    dependencyFiring: firing,
  });
};

/**
 * A refused `fire_on` move leaves the task where it is; only the chain limit
 * surfaces, as `tasks.automation_rejected`.
 */
const onFireRefused = async (args: {
  error: unknown;
  task: TaskInstance;
  projectId: number;
  firing: DependencyFiring;
}): Promise<void> => {
  const { error, task, firing } = args;
  if (!(error instanceof DomainError)) {
    log('fireOn: task=%s failed %o', task.publicId, loggableError(error));
    return;
  }
  log('fireOn: task=%s refused (%s)', task.publicId, error.code);
  if (error.code !== 'TASK_AUTOMATION_CHAIN_LIMIT') return;
  const current = await loadTask(task.id as number);
  if (!current) return;
  // The refused move wrote nothing.
  await emitTaskEvent({
    transaction: null,
    type: 'tasks.automation_rejected',
    projectId: args.projectId,
    task: await presentTask({ task: current }),
    facts: {
      transition: error.meta?.transition,
      error_code: error.code,
      [MOMENT_EVENTS[firing.moment].fact]: firing.cause,
    },
  });
};

type DependencyMoment = {
  moment: FireOnMoment;
  taskIds: number[];
  projectId: number;
  cause: DependencyMomentCause;
};

/**
 * The event of each task a write freed (`unblocked`) or released (`unheld`),
 * for the write to store with its own ({@link fireDependencyMoment} follows).
 */
export const dependencyMomentEvents = async (
  args: DependencyMoment & { transaction: Transaction }
): Promise<NaturaliEngineEvent[]> => {
  const { transaction } = args;
  const { type, fact } = MOMENT_EVENTS[args.moment];
  const tasks = (await db.Task.findAll({
    where: { id: args.taskIds },
    include: taskIncludes(),
    order: [['id', 'ASC']],
    transaction,
  })) as TaskInstance[];
  const events: Array<NaturaliEngineEvent | null> = [];
  for (const task of tasks) {
    events.push(
      await buildTaskEvent({
        transaction,
        type,
        projectId: args.projectId,
        task: await presentTask({ task, transaction }),
        facts: { [fact]: args.cause },
      })
    );
  }
  return events.filter((event) => {
    return event !== null;
  });
};

/**
 * Fires, for each task of a committed moment, the transition its workflow
 * marks with that `fire_on`. Detached from the causing write, so no refusal
 * fails or undoes it.
 */
export const fireDependencyMoment = async (
  args: DependencyMoment & { chainDepth: number }
): Promise<void> => {
  const { moment, cause, chainDepth, projectId } = args;
  const firing = { moment, cause, chainDepth };
  for (const id of args.taskIds) {
    const task = await loadTask(id);
    if (!task) continue;
    await fireOn({ task, firing }).catch((error: unknown) => {
      return onFireRefused({ error, task, projectId, firing });
    });
  }
};

/** Both moments of a write whose one task is the cause of each. */
type DependencyMoments = {
  freed: number[];
  unheld: number[];
  projectId: number;
  cause: DependencyMomentCause;
};

const bothMoments = (args: DependencyMoments): DependencyMoment[] => {
  const { freed, unheld, projectId, cause } = args;
  return [
    { moment: 'unblocked', taskIds: freed, projectId, cause },
    { moment: 'unheld', taskIds: unheld, projectId, cause },
  ];
};

export const dependencyMomentsEvents = async (
  args: DependencyMoments & { transaction: Transaction }
): Promise<NaturaliEngineEvent[]> => {
  const events: NaturaliEngineEvent[] = [];
  for (const moment of bothMoments(args)) {
    events.push(
      ...(await dependencyMomentEvents({
        ...moment,
        transaction: args.transaction,
      }))
    );
  }
  return events;
};

export const fireDependencyMoments = async (
  args: DependencyMoments & { chainDepth: number }
): Promise<void> => {
  for (const moment of bothMoments(args)) {
    await fireDependencyMoment({ ...moment, chainDepth: args.chainDepth });
  }
};

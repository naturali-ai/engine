import createDebug from 'debug';

import { db } from '../db';
import { adoptProjectPause } from './projectPause';
import { applyLocked, type TaskWithWorkflow } from './tasksAutomationLocking';

const log = createDebug('naturali-engine:tasks');

/**
 * An operator pause on a workflow instance.
 *
 * A workflow has no run object — its instance is the task — so the pause an
 * orchestration run gets lands here instead, and it stops the only work a task
 * drives on its own: a state's `on_enter` dispatch and the retry chain behind
 * it. Everything else about the task keeps working, transitions included: a move
 * costs nothing while every dispatch it would start is suppressed, so a board
 * stays usable under a pause instead of freezing.
 *
 * The suppressed dispatch is recorded as `automation_status: 'paused'`, which is
 * what `resumeTask` reads to know the state's `on_enter` never ran and must be
 * dispatched now. Without it a resume would either re-dispatch a state whose
 * work had already completed, or leave a state that never dispatched stuck.
 */

/**
 * Whose pause a task carries. A project pause (`projectPause.ts`) flags every
 * open task of the project as `project`, and the project's resume lifts
 * exactly those; a task an operator paused first stays paused.
 */
export type TaskPauseOrigin = 'operator' | 'project';

/** `automation_status` for a dispatch a pause suppressed, awaiting the resume. */
export const PAUSED_AUTOMATION_STATUS = 'paused';

export const isTaskPaused = (task: {
  pauseRequestedAt: Date | null;
}): boolean => {
  return task.pauseRequestedAt != null;
};

/** Whether the task waits out the backoff between two attempts of a dispatch. */
export const isBackingOff = (task: {
  automationStatus: string | null;
  activeDispatch: Record<string, unknown> | null;
}): boolean => {
  return (
    task.automationStatus === 'running' &&
    task.activeDispatch?.status === 'failed'
  );
};

/**
 * Admission refused the state's dispatch: the task takes the operator pause,
 * the refusal as its reason, and the dispatch is recorded as suppressed so
 * `resumeTask` dispatches it again. Answers the task when it still sat in the state.
 */
export const pauseDispatchOnRefusal = async (args: {
  taskPublicId: string;
  /** Holds while the refused attempt is still the task's. */
  guard: (task: TaskWithWorkflow) => boolean;
  reason: string;
  /** Stores the pause's event, in its transaction. */
  announce: NonNullable<Parameters<typeof applyLocked>[0]['announce']>;
}) => {
  log('pauseDispatchOnRefusal: task=%s', args.taskPublicId);
  return applyLocked({
    announce: args.announce,
    taskPublicId: args.taskPublicId,
    guard: args.guard,
    mutate: (task) => {
      task.pauseRequestedAt = task.pauseRequestedAt ?? new Date();
      task.pauseReason = task.pauseReason ?? args.reason;
      task.activeDispatch = null;
      task.automationStatus = PAUSED_AUTOMATION_STATUS;
    },
  });
};

/** {@link adoptProjectPause} for a task about to dispatch. */
export const adoptTaskProjectPause = (args: {
  taskId: number;
  projectId: number;
}): Promise<boolean> => {
  return adoptProjectPause({
    projectId: args.projectId,
    flag: (values) => {
      return db.Task.update(values, {
        where: { id: args.taskId, pauseRequestedAt: null },
      });
    },
  });
};

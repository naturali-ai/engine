import createDebug from 'debug';

import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { evaluateLogic } from './jsonLogicMapping';
import { loggableError } from './loggableError';
import { emitTaskEvent } from './taskEvents';
import { taskExpressionContext } from './taskExpressionContext';
import { readinessOfTask } from './taskReadiness';
import { type ActiveDispatch, presentTask, transitionTask } from './tasks';
import { activeDispatchOf, type Attempt } from './tasksAttempt';
import {
  applyLocked,
  loadTask,
  type TaskWithWorkflow,
} from './tasksAutomationLocking';
import type { OnEnter } from './workflowsValidation';

const log = createDebug('naturali-engine:tasks');

export const buildTaskContext = async (task: TaskWithWorkflow) => {
  return {
    task: taskExpressionContext({
      task,
      readiness: await readinessOfTask({ taskId: task.id as number }),
    }),
  };
};

// The matched rule could not be applied — guard-rejected, its target state
// full, or invalidated by a concurrent move. Surfaced rather than swallowed, so
// the task is never left silently parked as `completed`.
const REJECTION_CODES: ReadonlySet<string> = new Set([
  'TASK_GUARD_REJECTED',
  'TASK_STATE_FULL',
  'TASK_TRANSITION_CONFLICT',
  // Routed here to make the bound visible: otherwise the cycle stops silently,
  // barely better than looping.
  'TASK_AUTOMATION_CHAIN_LIMIT',
]);

/**
 * Surfaces a dispatch whose outcome did not route: either no `on_complete` rule
 * matched, or the matched rule's transition was rejected. Emits an event so the
 * task is never silently stuck. For a rejected transition it also flags the task
 * `automation_status: 'unrouted'` (atomically, only while our completion is
 * still current, so a concurrent transition's state is never clobbered) so
 * board queries can find it.
 */
export const surfaceUnrouted = async (args: {
  taskPublicId: string;
  projectId: number;
  result: unknown;
  rejected?: { transition: string; code: string };
  /** Marks the task `unrouted`: a rule may match, but its move was not made. */
  flag: boolean;
}): Promise<void> => {
  const announce = async (written: {
    task: TaskWithWorkflow;
    transaction: Transaction | null;
  }) => {
    const { task, transaction } = written;
    await emitTaskEvent({
      type: args.rejected
        ? 'tasks.automation_rejected'
        : 'tasks.automation_unrouted',
      projectId: args.projectId,
      task: await presentTask({ task, transaction: transaction ?? undefined }),
      facts: {
        result: args.result,
        ...(args.rejected
          ? {
              transition: args.rejected.transition,
              error_code: args.rejected.code,
            }
          : {}),
      },
      transaction,
    });
  };

  if (args.flag) {
    const flagged = await applyLocked({
      taskPublicId: args.taskPublicId,
      guard: (t) => {
        return t.automationStatus === 'completed';
      },
      mutate: (t) => {
        t.automationStatus = 'unrouted';
      },
      announce,
    });
    if (flagged) return;
  }
  const task = await loadTask(args.taskPublicId);
  // Nothing is written on the task: it stays as its completion left it.
  if (task) await announce({ task, transaction: null });
};

const routeOnComplete = async (args: {
  taskPublicId: string;
  onEnter: OnEnter;
  context: Record<string, unknown>;
  result: unknown;
  projectId: number;
  generationId: string | null;
  orchestrationRunId: string | null;
  toolId: string | null;
}): Promise<void> => {
  const rules = args.onEnter.onComplete ?? [];
  const matched = rules.find((rule) => {
    return Boolean(
      evaluateLogic(rule.when, { ...args.context, result: args.result })
    );
  });

  if (matched) {
    log(
      'routeOnComplete: task=%s -> transition=%s',
      args.taskPublicId,
      matched.transition
    );
    try {
      await transitionTask({
        id: args.taskPublicId,
        transition: matched.transition,
        // No principal moved the task: `generationId` / `orchestrationRunId`
        // below carry the cause, so the id is not duplicated here.
        principal: { kind: 'automation', id: null, actsFor: null },
        generationId: args.generationId,
        orchestrationRunId: args.orchestrationRunId,
        toolId: args.toolId,
      });
    } catch (error) {
      // Otherwise the task looks `completed` with no signal.
      if (error instanceof DomainError && REJECTION_CODES.has(error.code)) {
        log(
          'routeOnComplete: transition=%s rejected (%s) task=%s',
          matched.transition,
          error.code,
          args.taskPublicId
        );
        await surfaceUnrouted({
          taskPublicId: args.taskPublicId,
          projectId: args.projectId,
          result: args.result,
          rejected: { transition: matched.transition, code: error.code },
          flag: true,
        });
        return;
      }
      throw error;
    }
    return;
  }

  // No rule matched — the task stays put, automation_status stays 'completed',
  // and we surface the fact rather than leaving it silently stuck.
  await surfaceUnrouted({
    taskPublicId: args.taskPublicId,
    projectId: args.projectId,
    result: args.result,
    flag: false,
  });
};

/** The move's recorded cause: one column per dispatch kind. */
const causeOf = (args: { attempt: Attempt; task: TaskWithWorkflow }) => {
  const dispatch = activeDispatchOf(args.task);
  const idOf = (kind: ActiveDispatch['kind']) => {
    return dispatch?.kind === kind ? dispatch.id : null;
  };
  const { toolId } = args.attempt.onEnter.dispatch;
  return {
    generationId: idOf('generation'),
    orchestrationRunId: idOf('orchestration_run'),
    toolId: dispatch?.kind === 'tool_call' ? (toolId ?? null) : null,
  };
};

const routeOutcome = async (args: {
  attempt: Attempt;
  task: TaskWithWorkflow;
}): Promise<void> => {
  const { attempt, task } = args;
  const { onEnter, projectId, snapshot, taskPublicId } = attempt;

  if (task.automationStatus === 'completed') {
    await routeOnComplete({
      taskPublicId,
      onEnter,
      context: snapshot.context,
      result: task.lastResult,
      projectId,
      ...causeOf(args),
    });
    return;
  }
  if (task.automationStatus !== 'failed' || !onEnter.onFailure) return;
  await transitionTask({
    id: taskPublicId,
    transition: onEnter.onFailure,
    principal: { kind: 'automation', id: null, actsFor: null },
    ...causeOf(args),
  });
};

/**
 * Routes the outcome a dispatch committed, read off the task, through
 * `on_complete` / `on_failure`. A refused move leaves the task as it stands;
 * any other error rejects, for the queue to route it again.
 */
export const routeDispatch = async (args: {
  attempt: Attempt;
  task: TaskWithWorkflow;
}): Promise<void> => {
  try {
    await routeOutcome(args);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    log(
      'routeDispatch: task=%s not routed %o',
      args.attempt.taskPublicId,
      loggableError(error)
    );
  }
};

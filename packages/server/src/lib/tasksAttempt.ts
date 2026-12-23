import createDebug from 'debug';

import { INTERNAL_FAILURE, toStoredError } from './storedError';
import { emitTaskEvent } from './taskEvents';
import type { ActiveDispatch } from './tasks';
import { presentTask } from './tasks';
import {
  applyLocked,
  stillInState,
  type TaskWithWorkflow,
} from './tasksAutomationLocking';
import { failedDispatchIds } from './tasksDispatch';
import {
  isBackingOff,
  isTaskPaused,
  PAUSED_AUTOMATION_STATUS,
} from './tasksPause';
import {
  type DispatchSnapshot,
  kickTaskDispatches,
  replaceTaskDispatch,
} from './tasksQueue';
import type { Resumer } from './tasksResumer';
import type { WorkAuthority } from './workAuthority';
import type { OnEnter, RetryPolicy } from './workflowsValidation';

const log = createDebug('naturali-engine:tasks');

/** One attempt at the dispatch of one visit of a state. */
export type Attempt = {
  taskPublicId: string;
  projectId: number;
  stateName: string;
  token: number;
  /** 1-based. */
  attempt: number;
  runId: string;
  onEnter: OnEnter;
  snapshot: DispatchSnapshot;
  authority: WorkAuthority | null;
  resumedBy: Resumer;
  toolContext: Record<string, string> | null;
  /** The `tool_context` the visit began with, which `toolContext` may not be. */
  toolContextDigest: string;
};

const DISPATCH_KINDS: Record<
  OnEnter['dispatch']['kind'],
  ActiveDispatch['kind']
> = {
  agent: 'generation',
  tool: 'tool_call',
  orchestration: 'orchestration_run',
};

export const activeDispatchOf = (task: {
  activeDispatch: Record<string, unknown> | null;
}): ActiveDispatch | null => {
  return task.activeDispatch as ActiveDispatch | null;
};

/**
 * The attempt as `active_dispatch` names it. A state that declares no `retry`
 * records no attempt number.
 */
const dispatchState = (args: {
  attempt: Attempt;
  id: string | null;
  status: string;
}): ActiveDispatch => {
  const { onEnter, attempt } = args.attempt;
  return {
    kind: DISPATCH_KINDS[onEnter.dispatch.kind],
    id: args.id,
    status: args.status,
    ...(onEnter.retry ? { attempt } : {}),
  };
};

/** Whether the task's dispatch is `attempt`, begun and with no outcome yet. */
export const isAttemptRunning = (args: {
  task: TaskWithWorkflow;
  attempt: number;
}): boolean => {
  const dispatch = activeDispatchOf(args.task);
  return (
    args.task.automationStatus === 'running' &&
    dispatch?.status === 'running' &&
    (dispatch.attempt ?? 1) === args.attempt
  );
};

/** Whether an attempt may begin: none has, or the one before it failed. */
export const isAttemptDue = (task: TaskWithWorkflow): boolean => {
  if (task.automationStatus === null) return true;
  return isBackingOff(task);
};

/** The guard of every outcome: only the attempt still running writes one. */
export const stillRunning = (
  attempt: Pick<Attempt, 'stateName' | 'token' | 'attempt'>
) => {
  const inState = stillInState(attempt);
  return (task: TaskWithWorkflow): boolean => {
    return (
      inState(task) && isAttemptRunning({ task, attempt: attempt.attempt })
    );
  };
};

/**
 * Begins the attempt, or records it as suppressed when the task is paused: one
 * locked write decides, so a pause and a begin never both win. Answers whether
 * it began. A tool call is stamped with its `started_at`, which says when an
 * interrupted one may be settled.
 */
export const beginAttempt = async (attempt: Attempt): Promise<boolean> => {
  const isToolCall = attempt.onEnter.dispatch.kind === 'tool';
  const task = await applyLocked({
    taskPublicId: attempt.taskPublicId,
    guard: (t) => {
      return stillInState(attempt)(t) && isAttemptDue(t);
    },
    mutate: (t) => {
      if (isTaskPaused(t)) {
        t.activeDispatch = null;
        t.automationStatus = PAUSED_AUTOMATION_STATUS;
        return;
      }
      t.activeDispatch = {
        ...dispatchState({ attempt, id: null, status: 'running' }),
        ...(isToolCall ? { started_at: new Date().toISOString() } : {}),
      };
      t.automationStatus = 'running';
    },
  });
  return task?.automationStatus === 'running';
};

/** Records the generation or run the attempt started, once it exists. */
export const recordStarted = async (args: {
  attempt: Attempt;
  id: string | null;
}): Promise<void> => {
  await applyLocked({
    taskPublicId: args.attempt.taskPublicId,
    guard: stillRunning(args.attempt),
    mutate: (task) => {
      task.activeDispatch = dispatchState({ ...args, status: 'running' });
    },
  });
};

/**
 * Fails an attempt that will not be made, or never settled: `null` once the
 * dispatch has an outcome. The failed attempt before it stays the recorded cause.
 */
export const failUnsettled = (
  attempt: Attempt
): Promise<TaskWithWorkflow | null> => {
  return applyLocked({
    taskPublicId: attempt.taskPublicId,
    guard: (task) => {
      return (
        stillInState(attempt)(task) &&
        (task.automationStatus === null || task.automationStatus === 'running')
      );
    },
    mutate: (task) => {
      task.activeDispatch = isBackingOff(task)
        ? task.activeDispatch
        : dispatchState({
            attempt,
            id: activeDispatchOf(task)?.id ?? null,
            status: 'failed',
          });
      task.automationStatus = 'failed';
    },
  });
};

/** Writes the attempt's outcome, once: `null` when it no longer runs. */
export const settleAttempt = (args: {
  attempt: Attempt;
  id: string | null;
  status: 'completed' | 'failed';
  mutate?: (task: TaskWithWorkflow) => void;
}): Promise<TaskWithWorkflow | null> => {
  return applyLocked({
    taskPublicId: args.attempt.taskPublicId,
    guard: stillRunning(args.attempt),
    mutate: (task) => {
      task.activeDispatch = dispatchState(args);
      task.automationStatus = args.status;
      args.mutate?.(task);
    },
  });
};

// `backoff_seconds * backoff_multiplier^(next - 2)`: the first attempt never
// waits, so `next` is at least 2.
const backoffMs = (args: { retry: RetryPolicy; next: number }): number => {
  const base = args.retry.backoffSeconds ?? 0;
  const multiplier = args.retry.backoffMultiplier ?? 1;
  return base * multiplier ** (args.next - 2) * 1000;
};

/**
 * Whether the state's `retry` leaves the failed attempt another; then the next
 * one is queued behind its backoff, in the write that records the failure.
 * `automation_status` stays `running`: the attempt failed, not the automation.
 * A paused task's next attempt is due at once, for its begin to record it as
 * suppressed.
 */
export const queueRetry = async (args: {
  attempt: Attempt;
  error: unknown;
}): Promise<boolean> => {
  const { attempt } = args;
  const { retry } = attempt.onEnter;
  if (!retry || attempt.attempt >= retry.maxAttempts) return false;

  const next = attempt.attempt + 1;
  const { generationId, orchestrationRunId } = failedDispatchIds(args.error);
  const facts = {
    attempt: attempt.attempt,
    max_attempts: retry.maxAttempts,
    error: toStoredError({
      error: args.error,
      opaque: INTERNAL_FAILURE,
      label: 'task dispatch attempt',
    }),
    generation_id: generationId,
    orchestration_run_id: orchestrationRunId,
  };
  const task = await applyLocked({
    taskPublicId: attempt.taskPublicId,
    guard: stillRunning(attempt),
    mutate: async (t, transaction) => {
      t.activeDispatch = dispatchState({
        attempt,
        id: generationId ?? orchestrationRunId,
        status: 'failed',
      });
      const waitMs = isTaskPaused(t) ? 0 : backoffMs({ retry, next });
      await replaceTaskDispatch({
        task: t,
        attempt: next,
        resumedBy: attempt.resumedBy,
        snapshot: attempt.snapshot,
        toolContextDigest: attempt.toolContextDigest,
        availableAt: new Date(Date.now() + waitMs),
        transaction,
      });
    },
    announce: async ({ task: failed, transaction }) => {
      await emitTaskEvent({
        type: 'tasks.automation_retrying',
        projectId: attempt.projectId,
        task: await presentTask({ task: failed, transaction }),
        facts,
        transaction,
      });
    },
  });
  // Another delivery settled it, or the task moved on.
  if (!task) return true;
  log(
    'queueRetry: task=%s attempt %d/%d failed',
    attempt.taskPublicId,
    attempt.attempt,
    retry.maxAttempts
  );
  kickTaskDispatches();
  return true;
};

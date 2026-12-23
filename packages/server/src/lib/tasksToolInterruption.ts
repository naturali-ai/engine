import createDebug from 'debug';

import { settlesUnknown } from './dispatchInterruption';
import { toolCallTimeoutMs } from './externalToolCall';
import { type QueueClaim, retryItem } from './queue';
import { emitTaskEvent } from './taskEvents';
import { presentTask, transitionTask } from './tasks';
import { activeDispatchOf, type Attempt, stillRunning } from './tasksAttempt';
import { applyLocked, type TaskWithWorkflow } from './tasksAutomationLocking';
import { UNKNOWN_AUTOMATION_STATUS } from './tasksAutomationStatus';
import { taskDispatchIdempotencyKey } from './tasksToolAttempt';

const log = createDebug('naturali-engine:tasks');

/** The call an unknown outcome is about: its tool, attempt and key. */
const unknownFacts = (attempt: Attempt) => {
  return {
    tool_id: attempt.onEnter.dispatch.toolId ?? null,
    attempt: attempt.attempt,
    idempotency_key: taskDispatchIdempotencyKey({
      taskPublicId: attempt.taskPublicId,
      stateToken: attempt.token,
      attempt: attempt.attempt,
    }),
  };
};

const DEFAULT_GRACE_MS = 60_000;

/** How long past its timeout an interrupted call is left alone. */
export const interruptionGraceMs = (): number => {
  const envMs = Number(process.env.TASKS_DISPATCH_RECONCILE_GRACE_MS);
  return Number.isFinite(envMs) && envMs >= 0 ? envMs : DEFAULT_GRACE_MS;
};

/**
 * When the interrupted call may be settled: its target may still be answering
 * it until the timeout it was made with, plus the grace.
 */
export const settleableAt = (startedAt: string | undefined): number => {
  const started = Date.parse(startedAt ?? '');
  return Number.isFinite(started)
    ? started + toolCallTimeoutMs() + interruptionGraceMs()
    : 0;
};

/**
 * Settles how an interrupted tool call goes on, once it may be, and only while
 * it is still the call found. `unknown` ends it, never to be made again, and
 * stores `tasks.automation_unknown`;
 * `redeliver` leaves the caller to make it again under the same key. Before its
 * time the item waits, and it answers `null`.
 */
export const claimInterruptedToolCall = async (args: {
  task: TaskWithWorkflow;
  attempt: Attempt;
  item: QueueClaim;
}): Promise<'unknown' | 'redeliver' | null> => {
  const { attempt } = args;
  const startedAt = activeDispatchOf(args.task)?.started_at;
  const dueAt = settleableAt(startedAt);
  if (dueAt > Date.now()) {
    await retryItem({ item: args.item, availableAt: new Date(dueAt) });
    return null;
  }

  const unknown = settlesUnknown(attempt.onEnter.dispatch.onInterrupted);
  const claimed = await applyLocked({
    taskPublicId: attempt.taskPublicId,
    guard: (task) => {
      return (
        stillRunning(attempt)(task) &&
        activeDispatchOf(task)?.started_at === startedAt
      );
    },
    mutate: (task) => {
      const { started_at: _startedAt, ...rest } = task.activeDispatch ?? {};
      void _startedAt;
      if (unknown) {
        task.activeDispatch = { ...rest, status: UNKNOWN_AUTOMATION_STATUS };
        task.automationStatus = UNKNOWN_AUTOMATION_STATUS;
        return;
      }
      task.activeDispatch = { ...rest, started_at: new Date().toISOString() };
    },
    announce: async ({ task, transaction }) => {
      if (!unknown) return;
      await emitTaskEvent({
        type: 'tasks.automation_unknown',
        projectId: attempt.projectId,
        task: await presentTask({ task, transaction }),
        facts: unknownFacts(attempt),
        transaction,
      });
    },
  });
  if (!claimed) return null;
  log(
    'claimInterruptedToolCall: task=%s settles %s',
    attempt.taskPublicId,
    unknown ? 'unknown' : 'by redelivery'
  );
  return unknown ? 'unknown' : 'redeliver';
};

/** Fires `on_unknown` for a call settled unknown, when the state declares it. */
export const routeUnknownToolCall = async (args: {
  attempt: Attempt;
}): Promise<void> => {
  const { onEnter, taskPublicId } = args.attempt;
  if (!onEnter.onUnknown) return;
  await transitionTask({
    id: taskPublicId,
    transition: onEnter.onUnknown,
    principal: { kind: 'automation', id: null, actsFor: null },
    generationId: null,
    orchestrationRunId: null,
    toolId: onEnter.dispatch.toolId ?? null,
  });
};

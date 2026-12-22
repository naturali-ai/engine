import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { isAdmissionRefusal, refusalPauseReason } from './admission';
import { applyInputMapping } from './jsonLogicMapping';
import { loggableError } from './loggableError';
import { mapRunWithIncludes } from './orchestrationRunHelpers';
import type { MappedOrchestrationRun } from './orchestrations';
import type { QueueClaim } from './queue';
import { emitTaskEvent } from './taskEvents';
import { presentTask, stateByName } from './tasks';
import {
  activeDispatchOf,
  type Attempt,
  beginAttempt,
  isAttemptDue,
  isAttemptRunning,
  queueRetry,
  recordStarted,
  settleAttempt,
  stillRunning,
} from './tasksAttempt';
import {
  applyLocked,
  isStale,
  loadTask,
  type TaskWithWorkflow,
} from './tasksAutomationLocking';
import { buildTaskContext, routeDispatch } from './tasksAutomationRouting';
import { UNKNOWN_AUTOMATION_STATUS } from './tasksAutomationStatus';
import {
  type DispatchOutcome,
  type DispatchResult,
  failedDispatchIds,
  runDispatch,
  runFailure,
} from './tasksDispatch';
import { adoptTaskProjectPause, pauseDispatchOnRefusal } from './tasksPause';
import {
  type DispatchPayload,
  RUN_SETTLED_STATUSES,
  type RunWaitPayload,
  waitForRun,
} from './tasksQueue';
import { taskDispatchIdempotencyKey } from './tasksToolAttempt';
import {
  claimInterruptedToolCall,
  routeUnknownToolCall,
} from './tasksToolInterruption';
import { resolveTaskDefinition } from './taskWorkflowDefinition';
import { parseWorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:tasks');

/** What the visit's attempts run with: resolved once, by the first of them. */
const resolveSnapshot = async (args: {
  task: TaskWithWorkflow;
  payload: DispatchPayload;
  inputMapping: Record<string, unknown> | undefined;
}): Promise<Attempt['snapshot']> => {
  if (args.payload.snapshot) return args.payload.snapshot;
  const context = await buildTaskContext(args.task);
  return {
    context,
    inputs: applyInputMapping(args.inputMapping, context),
    toolContext: args.task.toolContext,
  };
};

/** The attempt an item names, or `null` once the task has moved past it. */
const loadAttempt = async (
  payload: DispatchPayload
): Promise<{ task: TaskWithWorkflow; attempt: Attempt } | null> => {
  const task = await loadTask(payload.taskId);
  const visit = { stateName: payload.stateName, token: payload.token };
  if (!task?.workflow || isStale({ task, ...visit })) return null;
  const { states } = await resolveTaskDefinition({
    task,
    workflow: task.workflow,
  });
  const onEnter = stateByName({ states, name: task.state })?.onEnter;
  if (!onEnter) return null;
  const storedAuthority =
    payload.authority === undefined ? task.authority : payload.authority;
  return {
    task,
    attempt: {
      ...visit,
      taskPublicId: task.publicId,
      projectId: task.projectId,
      attempt: payload.attempt,
      runId: payload.runId,
      onEnter,
      snapshot: await resolveSnapshot({
        task,
        payload,
        inputMapping: onEnter.dispatch.inputMapping,
      }),
      storedAuthority,
      authority: parseWorkAuthority(storedAuthority),
    },
  };
};

const headerContext = (
  bag: Record<string, unknown> | null
): Record<string, string> | undefined => {
  if (!bag) return undefined;
  return Object.fromEntries(
    Object.entries(bag).map(([key, value]) => {
      return [key, String(value)];
    })
  );
};

/** Fails the attempt for good and fires `on_failure` when the state has it. */
const failAttempt = async (args: { attempt: Attempt; error: unknown }) => {
  const { attempt, error } = args;
  log('failAttempt: task=%s %o', attempt.taskPublicId, loggableError(error));
  const { generationId, orchestrationRunId } = failedDispatchIds(error);
  const task = await settleAttempt({
    attempt,
    id: generationId ?? orchestrationRunId,
    status: 'failed',
  });
  if (task) await routeDispatch({ attempt, task });
};

/** Pauses the task on admission's refusal and announces it like an operator pause. */
const pauseRefusedAttempt = async (args: {
  attempt: Attempt;
  error: DomainError;
}): Promise<void> => {
  const { attempt } = args;
  const paused = await pauseDispatchOnRefusal({
    taskPublicId: attempt.taskPublicId,
    guard: stillRunning(attempt),
    reason: refusalPauseReason(args.error),
  });
  if (!paused) return;
  await emitTaskEvent({
    type: 'tasks.paused',
    projectId: attempt.projectId,
    task: await presentTask({ task: paused }),
  });
};

/**
 * What a failed attempt comes to: a pause when admission refused it, the next
 * attempt while `retry` leaves one, else the state's failure. Only execution is
 * retried, never routing.
 */
const settleFailure = async (args: {
  attempt: Attempt;
  error: unknown;
}): Promise<void> => {
  const { attempt, error } = args;
  if (isAdmissionRefusal(error)) {
    await pauseRefusedAttempt({ attempt, error });
    return;
  }
  if (await queueRetry(args)) return;
  await failAttempt(args);
};

/** Commits the result with the state's `payload_writes`, then routes it. */
const settleSuccess = async (args: {
  attempt: Attempt;
  dispatched: DispatchResult;
}): Promise<void> => {
  const { attempt } = args;
  const { result, generationId, orchestrationRunId } = args.dispatched;
  const task = await settleAttempt({
    attempt,
    id: generationId ?? orchestrationRunId,
    status: 'completed',
    mutate: (t) => {
      // Evaluated over the `{task, result}` context `on_complete` rules see.
      const writes = applyInputMapping(attempt.onEnter.dispatch.payloadWrites, {
        ...attempt.snapshot.context,
        result,
      });
      t.lastResult = result;
      if (Object.keys(writes).length > 0) {
        t.payload = { ...t.payload, ...writes };
      }
    },
  });
  if (!task) {
    log('settleSuccess: discarding stale result task=%s', attempt.taskPublicId);
    return;
  }
  await routeDispatch({ attempt, task });
};

const makeAttempt = async (args: {
  attempt: Attempt;
  payload: DispatchPayload;
}): Promise<void> => {
  const { attempt, payload } = args;
  const { snapshot } = attempt;
  let outcome: DispatchOutcome;
  try {
    outcome = await runDispatch({
      dispatch: attempt.onEnter.dispatch,
      projectId: attempt.projectId,
      taskPublicId: attempt.taskPublicId,
      inputs: snapshot.inputs,
      taskContext: snapshot.context,
      authority: attempt.authority,
      toolContext: headerContext(snapshot.toolContext),
      runId: attempt.runId,
      idempotencyKey: taskDispatchIdempotencyKey({
        taskPublicId: attempt.taskPublicId,
        stateToken: attempt.token,
        attempt: attempt.attempt,
      }),
      onDispatchStarted: async ({ generationId, orchestrationRunId }) => {
        const id = generationId ?? orchestrationRunId;
        await recordStarted({ attempt, id });
        if (!orchestrationRunId) return;
        await waitForRun({
          wait: {
            ...payload,
            authority: attempt.storedAuthority,
            snapshot,
            handedOff: false,
          },
        });
      },
    });
  } catch (error) {
    await settleFailure({ attempt, error });
    return;
  }
  // A started run is settled from the item that waits for it.
  if (outcome.kind === 'settled') {
    await settleSuccess({ attempt, dispatched: outcome.dispatched });
  }
};

/**
 * An attempt a stopped worker had begun, which never starts its work twice. A
 * run is found again by its id, a tool call follows `on_interrupted`, and a
 * generation, whose outcome nobody recorded, fails the state with no retry.
 */
const recoverAttempt = async (args: {
  task: TaskWithWorkflow;
  attempt: Attempt;
  payload: DispatchPayload;
  item: QueueClaim;
}): Promise<void> => {
  const { task, attempt } = args;
  const { kind } = attempt.onEnter.dispatch;
  log('recoverAttempt: task=%s kind=%s', attempt.taskPublicId, kind);
  if (kind === 'orchestration') {
    await makeAttempt(args);
    return;
  }
  if (kind === 'tool') {
    const claimed = await claimInterruptedToolCall(args);
    if (claimed === 'unknown') await routeUnknownToolCall({ attempt });
    if (claimed === 'redeliver') await makeAttempt(args);
    return;
  }
  await failAttempt({
    attempt,
    error: new DomainError(
      'GENERATION_INTERRUPTED',
      'The process running the dispatch stopped before it settled.',
      { generation_id: activeDispatchOf(task)?.id ?? undefined }
    ),
  });
};

/**
 * Drives the dispatch an item names from wherever the task says it stands: not
 * begun, begun by a worker that stopped, or settled and not yet routed. An item
 * the task has moved past does nothing.
 */
export const runStateAutomation = async (args: {
  payload: DispatchPayload;
  item: QueueClaim;
}): Promise<void> => {
  const loaded = await loadAttempt(args.payload);
  if (!loaded) return;
  const { task, attempt } = loaded;
  const status = task.automationStatus;

  if (isAttemptRunning({ task, attempt: attempt.attempt })) {
    await recoverAttempt({ ...args, ...loaded });
    return;
  }
  if (status === 'completed' || status === 'failed') {
    await routeDispatch(loaded);
    return;
  }
  if (status === UNKNOWN_AUTOMATION_STATUS) {
    await routeUnknownToolCall({ attempt });
    return;
  }
  if (!isAttemptDue(task)) return;

  await adoptTaskProjectPause({
    taskId: task.id as number,
    projectId: attempt.projectId,
  });
  if (await beginAttempt(attempt)) await makeAttempt({ ...args, attempt });
};

const deletedRun = (runId: string): DomainError => {
  return new DomainError(
    'ORCHESTRATION_DISPATCH_FAILED',
    `Run '${runId}' was deleted before it settled.`,
    { orchestration_run_id: runId }
  );
};

/** Settles and routes the attempt whose run settled, or is gone. */
const settleFromRun = async (args: {
  attempt: Attempt;
  wait: RunWaitPayload;
  run: MappedOrchestrationRun | null;
}): Promise<void> => {
  const { attempt, run, wait } = args;
  const error = run ? runFailure(run) : deletedRun(wait.runId);
  if (error) {
    // A run that parked on outside input is not started over.
    const settle = wait.handedOff ? failAttempt : settleFailure;
    await settle({ attempt, error });
    return;
  }
  await settleSuccess({
    attempt,
    dispatched: {
      result: run?.state ?? {},
      generationId: null,
      orchestrationRunId: wait.runId,
      toolId: null,
    },
  });
};

/** Drives the wait an item names, once its run comes to rest. */
export const settleRunWait = async (args: {
  wait: RunWaitPayload;
}): Promise<void> => {
  const { wait } = args;
  const loaded = await loadAttempt(wait);
  if (!loaded) return;
  const { attempt, task } = loaded;
  if (!isAttemptRunning({ task, attempt: attempt.attempt })) {
    // Settled by a delivery that stopped before it routed.
    if (activeDispatchOf(task)?.id === wait.runId) await routeDispatch(loaded);
    return;
  }

  const row = await db.OrchestrationRun.findOne({
    where: { publicId: wait.runId },
    attributes: ['id', 'status'],
  });
  if (row && !RUN_SETTLED_STATUSES.has(row.status)) {
    await waitForRun({ wait });
    return;
  }
  const run = row && (await mapRunWithIncludes(row.id as number));
  await settleFromRun({ attempt, wait, run });
};

/** The item's attempts are over: a dispatch it never settled is failed. */
export const abandonStateAutomation = async (args: {
  payload: DispatchPayload;
}): Promise<void> => {
  const { payload } = args;
  await applyLocked({
    taskPublicId: payload.taskId,
    guard: (task) => {
      return (
        !isStale({ task, ...payload }) &&
        (task.automationStatus === null || task.automationStatus === 'running')
      );
    },
    mutate: (task) => {
      const dispatch = activeDispatchOf(task);
      if (dispatch) task.activeDispatch = { ...dispatch, status: 'failed' };
      task.automationStatus = 'failed';
    },
  });
};

import createDebug from 'debug';

import { db } from '../db';
import { outliveCaller } from './callerSignal';
import { loggableError } from './loggableError';
import {
  type ClaimedTask,
  getOrchestrationQueueDriver,
  type OrchestrationQueueDriver,
  queueDriverName,
} from './orchestration-queue-drivers';
import { taskLeaseTtlMs } from './orchestration-queue-drivers/config';
import { driveQueuedRun, redriveRun, wakeRun } from './orchestrationEngine';
import { orchestrationQueue, toRunTask } from './orchestrationQueue';
import { withTaskLeaseHeld } from './orchestrationTaskLease';
import { writeWorkerHeartbeat } from './orchestrationWorkerHealth';
import {
  drainQueue,
  effectiveClaimLimit,
  heldItemCount,
  registerQueue,
} from './queue';
import { runAsJob } from './requestCorrelation';
import { createScheduler } from './scheduler';

const log = createDebug('naturali-engine:orchestrations');

const DEFAULT_WORKER_BATCH = 10;

const workerBatchLimit = (): number => {
  const configured = Number(process.env.ORCHESTRATION_WORKER_BATCH);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_WORKER_BATCH;
};

/**
 * The global per-worker-process concurrency cap (`ORCHESTRATION_WORKER_CONCURRENCY`,
 * D10): the maximum number of simultaneously claimed, unacked tasks this process
 * may hold at any instant, across ticks. Unset (or invalid) means no cross-tick
 * cap: the per-tick batch size alone bounds it. A fleet of P workers bounds
 * global concurrency at `P × CONCURRENCY`.
 */
const workerConcurrencyLimit = (): number | undefined => {
  const configured = Number(process.env.ORCHESTRATION_WORKER_CONCURRENCY);
  return Number.isFinite(configured) && configured > 0 ? configured : undefined;
};

// Of a driver outside the internal queue, tracked across ticks so the
// concurrency cap holds when a slow task spans several.
let externalInFlight = 0;

/** The tasks currently claimed-and-unacked by this worker process. */
export const inFlightTaskCount = (): number => {
  return externalInFlight + heldItemCount({ queue: orchestrationQueue });
};

// A failed claim deliberately does not update this, so the value ages out and
// the healthcheck reports unhealthy — a worker whose timer fires but cannot
// reach the queue is not doing its job.
let lastSuccessfulDrainAt: number | null = null;

/**
 * Epoch milliseconds of this process's last successful queue claim, or `null`
 * if it has not completed one yet. The liveness signal behind the worker
 * heartbeat file (see {@link writeWorkerHeartbeat}).
 */
export const lastSuccessfulDrainAtMs = (): number | null => {
  return lastSuccessfulDrainAt;
};

const recordSuccessfulDrain = (args: { at: number }): void => {
  lastSuccessfulDrainAt = args.at;
};

/** Test-only: forgets the last successful drain so liveness starts cold. */
export const resetLastSuccessfulDrain = (): void => {
  lastSuccessfulDrainAt = null;
};

export { effectiveClaimLimit };

// A run in one of these states has nothing to drive: the task is a no-op left
// over from a cancel or a completed drive, so the worker just acks it.
const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'expired',
]);

/**
 * Drives one claimed task: loads its run, dispatches to the matching engine
 * entry point by kind and current run status, then the caller acks. A task
 * whose run has vanished or already reached a terminal state is a no-op (the
 * run was cancelled or already driven) — it is simply acked.
 *
 * The engine functions catch their own execution failures and settle the run as
 * `failed`, so a normal drive resolves; this only rethrows on an unexpected
 * infrastructure error, which leaves the task un-acked for lease-based
 * redelivery.
 */
export const handleRunTask = async (args: {
  task: Pick<ClaimedTask, 'id' | 'kind' | 'orchestrationRunId'>;
}): Promise<void> => {
  const { task } = args;
  const run = await db.OrchestrationRun.findByPk(task.orchestrationRunId);
  if (!run) {
    log(
      'handleRunTask: run %d gone, acking task %s',
      task.orchestrationRunId,
      task.id
    );
    return;
  }
  if (TERMINAL_STATUSES.has(run.status)) {
    log(
      'handleRunTask: run %s already %s, acking task %s',
      run.publicId,
      run.status,
      task.id
    );
    return;
  }

  log(
    'handleRunTask: task=%s kind=%s run=%s status=%s',
    task.id,
    task.kind,
    run.publicId,
    run.status
  );

  // A parked run has nothing for a worker to drive — every resumption is
  // request-driven — and re-driving one that an operator paused would run the
  // very work the pause stopped. The scheduler's wake claim is guarded
  // on `sleeping`, so a `wake` task never arrives for a parked run.
  if (run.status === 'awaiting_input') {
    log(
      'handleRunTask: run %s is awaiting input, acking task %s',
      run.publicId,
      task.id
    );
    return;
  }

  if (task.kind === 'wake') {
    await wakeRun({ run });
    return;
  }
  // A `running` run here is one the reaper reclaimed after a crash.
  // Request-driven resumes drive inline and never enqueue a task, so no
  // `resume` kind is produced today.
  if (run.status === 'queued') {
    await driveQueuedRun({ run });
    return;
  }
  await redriveRun({ run });
};

registerQueue({
  queue: orchestrationQueue,
  handle: ({ item }) => {
    const task = toRunTask(item);
    return handleRunTask({ task: { ...task, id: task.publicId } });
  },
  retryDelayMs: taskLeaseTtlMs,
  onPolled: recordSuccessfulDrain,
  worker: {
    batch: workerBatchLimit,
    concurrency: workerConcurrencyLimit,
    intervalMs: 5000,
    intervalEnv: 'ORCHESTRATION_WORKER_INTERVAL_MS',
    disabledEnv: 'ORCHESTRATION_WORKER_DISABLED',
    active: () => {
      return queueDriverName() === 'postgres';
    },
  },
});

/**
 * Claims one batch from a driver outside the internal queue and drives each
 * task to its next resting point, acking on completion. The lease is heartbeaten
 * for the length of the drive; a task whose handler throws is left un-acked, so
 * its lease expires and it is redelivered.
 */
const drainExternalDriver = async (args: {
  driver: OrchestrationQueueDriver;
  limit?: number;
  now?: Date;
}): Promise<number> => {
  const { driver } = args;
  const limit = effectiveClaimLimit({
    batch: args.limit ?? workerBatchLimit(),
    concurrency: workerConcurrencyLimit(),
    inFlight: externalInFlight,
  });

  let tasks: ClaimedTask[];
  try {
    tasks = await driver.claim({ limit, now: args.now });
  } catch (error) {
    log('drainExternalDriver: claim failed %o', loggableError(error));
    return 0;
  }
  recordSuccessfulDrain({ at: (args.now ?? new Date()).getTime() });

  externalInFlight += tasks.length;
  await Promise.all(
    tasks.map(async (task) => {
      try {
        await runAsJob(() => {
          return withTaskLeaseHeld({
            task,
            run: () => {
              return handleRunTask({ task });
            },
          });
        });
        await driver.ack({ task });
      } catch (error) {
        log(
          'drainExternalDriver: handle failed task=%s %o',
          task.id,
          loggableError(error)
        );
      } finally {
        externalInFlight -= 1;
      }
    })
  );

  return tasks.length;
};

/**
 * Claims one batch of due tasks from the active driver and drives each to its
 * next resting point. Returns the number of tasks claimed this call.
 */
export const drainQueueOnce = async (args?: {
  limit?: number;
  now?: Date;
}): Promise<number> => {
  const driver = getOrchestrationQueueDriver();
  return driver.name === 'postgres'
    ? drainQueue({ queue: orchestrationQueue, ...args })
    : drainExternalDriver({ driver, ...args });
};

// Lets a single-process deployment drive the queue without a separate worker.
// `ORCHESTRATION_WORKER_DISABLED=true` keeps the API tier request-only for
// deployments running a dedicated worker fleet.
export const kickWorker = (): void => {
  if (process.env.ORCHESTRATION_WORKER_DISABLED === 'true') return;
  // A drain catches its own claim and per-task errors, so this never rejects.
  outliveCaller(() => {
    void drainQueueOnce();
  });
};

const SETTLE_POLL_MS = 50;

/**
 * Waits up to `timeoutMs` for the tasks held from a driver outside the internal
 * queue. One still running is left un-acked: its lease expires and it is
 * redelivered. Returns how many are.
 */
export const settleExternalTasks = async (args: {
  timeoutMs: number;
}): Promise<number> => {
  const deadline = Date.now() + args.timeoutMs;
  while (externalInFlight > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, SETTLE_POLL_MS);
    });
  }
  return externalInFlight;
};

/** The tick of a driver the queue worker does not drive. */
const drainExternalQueue = async (): Promise<number> => {
  const driver = getOrchestrationQueueDriver();
  return driver.name === 'postgres' ? 0 : drainExternalDriver({ driver });
};

/**
 * Publishes this process's liveness to the heartbeat file after the drain, so a
 * container healthcheck can tell a working worker from a wedged one. A no-op
 * unless `ORCHESTRATION_WORKER_HEARTBEAT_FILE` is set, so the in-API worker
 * writes nothing by default. Returns 0 to satisfy the `Sweep` contract.
 */
export const publishWorkerHeartbeat = async (): Promise<number> => {
  await writeWorkerHeartbeat({
    lastSuccessfulDrainAtMs: lastSuccessfulDrainAt,
  });
  return 0;
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 5000,
  envVar: 'ORCHESTRATION_WORKER_INTERVAL_MS',
  disabledEnvVar: 'ORCHESTRATION_WORKER_DISABLED',
  sweeps: [drainExternalQueue, publishWorkerHeartbeat],
});

/**
 * Starts what the orchestration worker runs beside the queue worker
 * (`startQueueWorker`): the liveness heartbeat, and the drain of a driver
 * outside the internal queue. Repeated calls are a no-op and the timer is
 * unref'd.
 */
export const startOrchestrationWorker = scheduler.start;

/** Stops it (graceful shutdown / test teardown). */
export const stopOrchestrationWorker = scheduler.stop;

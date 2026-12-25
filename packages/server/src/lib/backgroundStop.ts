import createDebug from 'debug';

import { auditor } from './auditor';
import { stopChannelSocketWorker } from './channelSocketWorker';
import { stopEvalReaper } from './evaluationWorker';
import { stopOrchestrationScheduler } from './orchestrationScheduler';
import {
  settleExternalTasks,
  stopOrchestrationWorker,
} from './orchestrationWorker';
import { stopQueueWorker } from './queues';
import { stopSupervisionClock } from './supervisionClock';

const log = createDebug('naturali-engine:worker');

// Container runtimes kill a process a set time after `SIGTERM` (30 s by
// default on ECS and Kubernetes): the grace must leave about 10 s of it for
// releasing the items still running and storing the audit results.
const DEFAULT_STOP_GRACE_MS = 20_000;

/** How long running work gets to finish once the process is told to stop. */
export const stopGraceMs = (): number => {
  const parsed = Number(process.env.BACKGROUND_STOP_GRACE_MS || NaN);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_STOP_GRACE_MS;
};

/**
 * Stops the background work of this process: nothing new is claimed, what is
 * running gets `timeoutMs` to finish, and the rest goes back to its queue for
 * another worker.
 */
export const stopBackgroundWork = async (args?: {
  timeoutMs?: number;
}): Promise<void> => {
  const timeoutMs = args?.timeoutMs ?? stopGraceMs();
  stopOrchestrationScheduler();
  stopOrchestrationWorker();
  stopEvalReaper();
  stopSupervisionClock();
  const [items, tasks] = await Promise.all([
    stopQueueWorker({ timeoutMs }),
    settleExternalTasks({ timeoutMs }),
    stopChannelSocketWorker({ timeoutMs }),
  ]);
  // Stores the results of audit intents the finished work opened.
  await auditor.close();
  log('stopBackgroundWork: %d item(s) still running', items + tasks);
};

/** Stops the background work, then the process, on `SIGTERM` or `SIGINT`. */
export const stopOnSignal = (args?: { onSignal?: () => void }): void => {
  const stop = (signal: string) => {
    log('stopOnSignal: received %s', signal);
    args?.onSignal?.();
    void stopBackgroundWork().finally(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
};

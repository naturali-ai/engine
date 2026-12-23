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

const log = createDebug('naturali-engine:worker');

// Container runtimes kill a process soon after `SIGTERM` (30 s by default on
// ECS and Kubernetes): what is left of that window is for releasing the items
// still running and storing the audit results.
const SHUTDOWN_TIMEOUT_MS = 20_000;

/**
 * Stops the background work of this process: nothing new is claimed, what is
 * running gets `timeoutMs` to finish, and the rest goes back to its queue for
 * another worker.
 */
export const stopBackgroundWork = async (args?: {
  timeoutMs?: number;
}): Promise<void> => {
  const timeoutMs = args?.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  stopOrchestrationScheduler();
  stopOrchestrationWorker();
  stopEvalReaper();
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

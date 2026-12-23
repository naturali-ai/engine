import createDebug from 'debug';

import { outliveCaller } from './callerSignal';
import {
  failQueuedExecution,
  runQueuedExecution,
} from './playbookExecutionWork';
import { failQueuedExport, renderQueuedExport } from './playbookExportRender';
import {
  playbookExecutionQueue,
  playbookExportQueue,
  recordIdOf,
} from './playbookQueues';
import { drainQueue, type QueueItem, registerQueue, retryItem } from './queue';

const log = createDebug('naturali-engine:playbookWorker');

const BATCH = 20;
const RETRY_DELAY_MS = 30_000;
const DISABLED_ENV = 'PLAYBOOK_WORKER_DISABLED';

const worker = {
  batch: () => {
    return BATCH;
  },
  concurrency: () => {
    return BATCH;
  },
  intervalMs: 5000,
  intervalEnv: 'PLAYBOOK_WORKER_INTERVAL_MS',
  disabledEnv: DISABLED_ENV,
};

const retryDelayMs = () => {
  return RETRY_DELAY_MS;
};

/** The record the item names; a throw, so the item fails, when it names none. */
const recordOf = (args: {
  item: QueueItem;
  key: 'executionId' | 'exportId';
}): number => {
  const id = recordIdOf(args);
  if (id === null) {
    throw new Error(
      `Playbook item ${args.item.publicId} names no ${args.key}.`
    );
  }
  return id;
};

registerQueue({
  queue: playbookExecutionQueue,
  handle: async ({ item }) => {
    const executionId = recordOf({ item, key: 'executionId' });
    const wait = await runQueuedExecution({ executionId });
    // Kept in its place until then; a retry that records no failure.
    if (wait) await retryItem({ item, availableAt: wait });
  },
  retryDelayMs,
  onFailed: async ({ item, error }) => {
    const executionId = recordIdOf({ item, key: 'executionId' });
    if (executionId !== null) await failQueuedExecution({ executionId, error });
  },
  worker,
});

registerQueue({
  queue: playbookExportQueue,
  handle: async ({ item }) => {
    await renderQueuedExport({ exportId: recordOf({ item, key: 'exportId' }) });
  },
  retryDelayMs,
  onFailed: async ({ item, error }) => {
    const exportId = recordIdOf({ item, key: 'exportId' });
    if (exportId !== null) await failQueuedExport({ exportId, error });
  },
  worker,
});

/**
 * Claims from both queues until neither has a due item; a claim or handler
 * that fails never rejects it. A settle queues the
 * next wave as it goes, so one drain carries a cascade to rest. Returns how
 * many items it claimed.
 */
export const drainPlaybookQueues = async (
  args: { now?: Date } = {}
): Promise<number> => {
  log('drainPlaybookQueues');
  let total = 0;
  for (;;) {
    const claimed = await Promise.all([
      drainQueue({ queue: playbookExecutionQueue, now: args.now }),
      drainQueue({ queue: playbookExportQueue, now: args.now }),
    ]);
    const count = claimed[0] + claimed[1];
    if (count === 0) return total;
    total += count;
  }
};

const drains = new Set<Promise<number>>();

/** Drains both queues now rather than at the next tick, detached from the caller. */
export const kickPlaybookWorker = (): void => {
  if (process.env[DISABLED_ENV] === 'true') return;
  outliveCaller(() => {
    const drain = drainPlaybookQueues();
    drains.add(drain);
    void drain.finally(() => {
      drains.delete(drain);
    });
  });
};

/** Awaits every drain a kick started, and the ones those start; for tests and shutdown. */
export const flushPlaybookExecutions = async (): Promise<void> => {
  while (drains.size > 0) await Promise.allSettled([...drains]);
};

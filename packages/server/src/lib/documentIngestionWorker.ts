import { DOCUMENT_FAILURES } from './documentFailures';
import {
  awaitsCallback,
  findOwnedDocument,
  type IngestionAttempt,
} from './documentIngestionAttempt';
import { failIngestion } from './documentIngestionCore';
import { runIngestion } from './documentIngestionPipeline';
import {
  attemptOnly,
  ingestionQueue,
  toIngestionTask,
  wakeIngestions,
} from './documentIngestionQueue';
import {
  conversionDeadline,
  failOverdueConversion,
} from './documentIngestionRecovery';
import {
  drainQueue,
  kickQueue,
  type QueueItem,
  registerQueue,
  retryItem,
} from './queue';

const WORKER_BATCH = 10;
const RETRY_DELAY_MS = 30_000;
const DEFAULT_CONCURRENCY = 20;

const workerConcurrency = (): number => {
  const configured = Number(process.env.INGESTION_WORKER_CONCURRENCY);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_CONCURRENCY;
};

/**
 * Parks the item until the callback wakes it, or until the deadline fails the
 * document. What ends the wait writes the document before it wakes the item, so
 * the wait is checked once the item is parked: a callback in between found
 * nothing to wake.
 */
const parkUntilCallback = async (args: {
  item: QueueItem;
  attempt: IngestionAttempt;
}): Promise<void> => {
  const { attempt, item } = args;
  const doc = await findOwnedDocument({ attempt });
  if (!doc || (await failOverdueConversion(doc))) return;
  await retryItem({
    item,
    availableAt: conversionDeadline(doc),
    payload: attemptOnly(item.payload),
  });
  if (await awaitsCallback({ attempt })) return;
  await wakeIngestions({ docId: attempt.docId });
};

const handleIngestion = async (args: { item: QueueItem }): Promise<void> => {
  const { item } = args;
  const task = await toIngestionTask(item);
  if (!task) throw new Error(`Ingestion item ${item.publicId} does not read.`);
  const { attempt, input } = task;
  const outcome = await runIngestion({
    attempt,
    run: { mode: 'queued', input },
  });
  if (outcome === 'deferred') await parkUntilCallback({ item, attempt });
};

registerQueue({
  queue: ingestionQueue,
  handle: handleIngestion,
  retryDelayMs: () => {
    return RETRY_DELAY_MS;
  },
  onFailed: async ({ item }) => {
    const task = await toIngestionTask(item);
    if (!task) return;
    await failIngestion({
      attempt: task.attempt,
      error: DOCUMENT_FAILURES.INGESTION_FAILED,
    });
  },
  failedPayload: attemptOnly,
  worker: {
    batch: () => {
      return WORKER_BATCH;
    },
    concurrency: workerConcurrency,
    intervalMs: 5000,
    intervalEnv: 'INGESTION_WORKER_INTERVAL_MS',
    disabledEnv: 'INGESTION_WORKER_DISABLED',
  },
});

/** Starts on what was just enqueued or woken, rather than at the next tick. */
export const kickIngestionWorker = (): void => {
  kickQueue({ queue: ingestionQueue });
};

/** Claims one batch of due ingests and runs each. Returns how many. */
export const drainIngestionOnce = async (args?: {
  now?: Date;
}): Promise<number> => {
  return drainQueue({ queue: ingestionQueue, ...args });
};

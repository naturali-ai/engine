/**
 * What runs the background generations (`generationQueue.ts`). A turn marks its
 * item started right before its model call: interrupted before that, it starts
 * again; after it, it is not repeated and fails as interrupted.
 */
import createDebug from 'debug';

import { causationChainOf, runWithCausationChain } from './eventCausation';
import { runBackgroundTurn } from './generationBackgroundRun';
import {
  failUnrunGeneration,
  generationInterrupted,
} from './generationFailure';
import { claimQueuedGeneration } from './generationPendingState';
import {
  backgroundGenerations,
  openQueuedTurn,
  startedPayload,
} from './generationQueue';
import { generations } from './generations';
import { type HeldTurn, takeHeldTurn } from './heldTurns';
import {
  doublingRetryDelayMs,
  INTERRUPTED,
  type QueueItem,
  registerQueue,
  startEffect,
} from './queue';
import { restoreQueuedTurn } from './queuedTurn';
import { isStandingRefusal } from './standingRefusal';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:generation');

const generationIdOf = (item: QueueItem): string => {
  return String(item.payload.generation_id);
};

const turnOf = async (item: QueueItem): Promise<HeldTurn | null> => {
  const generationId = generationIdOf(item);
  const held = takeHeldTurn(generationId);
  if (held) return held;
  const turn = await restoreQueuedTurn({
    generationId,
    ...(await openQueuedTurn(item.payload)),
  });
  return turn && { turn };
};

const start = async (item: QueueItem): Promise<void> => {
  const generationId = generationIdOf(item);
  const held = await turnOf(item);
  if (!held) return;
  await startEffect({
    queue: backgroundGenerations,
    item,
    payload: startedPayload(item.payload),
  });
  if (!(await claimQueuedGeneration({ publicId: generationId }))) {
    log('start: already settled generationId=%s', generationId);
    held.onLeft?.();
    return;
  }
  await runBackgroundTurn(held);
};

/** The queue's own error is an interruption's; any other is the refusal's. */
const isInterruption = (args: {
  item: QueueItem;
  error: StoredError;
}): boolean => {
  return args.item.effectStarted || args.error.code === INTERRUPTED.code;
};

/**
 * Fails a generation the queue gives up. One whose lease still holds is running
 * somewhere, or falls to the lease sweep.
 */
const giveUp = async (args: {
  item: QueueItem;
  error: StoredError;
}): Promise<void> => {
  const { error, item } = args;
  const generationId = generationIdOf(item);
  log('giveUp: generationId=%s code=%s', generationId, error.code);
  const row = await generations.findByPublicId({ id: generationId });
  if (!row) return;
  await failUnrunGeneration({
    generationId,
    tracePublicId: row.trace.publicId,
    fence: 'unheld',
    error: isInterruption({ item, error })
      ? generationInterrupted(generationId)
      : error,
  });
};

registerQueue({
  queue: backgroundGenerations,
  handle: ({ item }) => {
    return runWithCausationChain({
      chain: causationChainOf(item.payload),
      fn: () => {
        return start(item);
      },
    });
  },
  onFailed: giveUp,
  failedPayload: startedPayload,
  isFinal: isStandingRefusal,
  retryDelayMs: doublingRetryDelayMs,
  worker: {
    batch: () => {
      return 20;
    },
    intervalMs: 1000,
    intervalEnv: 'GENERATION_WORKER_INTERVAL_MS',
    disabledEnv: 'GENERATION_WORKER_DISABLED',
  },
});

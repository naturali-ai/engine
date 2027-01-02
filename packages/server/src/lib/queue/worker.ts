import createDebug from 'debug';

import { outliveCaller } from '../callerSignal';
import { loggableError } from '../loggableError';
import { runAsJob } from '../requestCorrelation';
import { resolveIntervalMs } from '../scheduler';
import { claimItems, queuesWithWork } from './claim';
import { startClock } from './clock';
import { consumerOf, registeredConsumers } from './registry';
import { runItem } from './run';
import { releaseItem } from './settle';
import type { Queue, QueueConsumer, QueueItem } from './types';

const log = createDebug('naturali-engine:queue');

type Held = { consumer: QueueConsumer; item: QueueItem };

const held = new Set<Held>();
const drains = new Set<Promise<number>>();
/** Claims in progress: a stop waits for each, as its items are held or given back. */
const claims = new Set<Promise<Held[]>>();
/** Slots a claim in progress may fill, counted so concurrent drains share the cap. */
const reserved = new Map<string, number>();
/** Queues to drain again once no claim is in progress ({@link workQueue}). */
const missed = new Set<string>();
/** Ticks still asking which queues have work. */
const ticks = new Set<Promise<void>>();
let clock: ReturnType<typeof startClock> | undefined;
let stopping = false;

/** The items of `queue` this process holds. */
export const heldItemCount = (args: { queue: Queue }): number => {
  return [...held].filter((entry) => {
    return entry.consumer.queue === args.queue;
  }).length;
};

/**
 * What a drain may claim: the batch, within what `concurrency` leaves beside
 * the items already in flight.
 */
export const effectiveClaimLimit = (args: {
  batch: number;
  concurrency: number | undefined;
  inFlight: number;
}): number => {
  if (args.concurrency === undefined) return args.batch;
  return Math.max(0, Math.min(args.batch, args.concurrency - args.inFlight));
};

type DrainArgs = {
  queue: Queue;
  limit?: number;
  now?: Date;
  /** Called once the claim ended, its slots counted by what it took. */
  onClaimed?: () => void;
  /** Called as each item settles, before the rest of the batch does. */
  onSettled?: (args: { item: QueueItem }) => void;
};

/** What a claim keeps: none once the stop began, given back unrun. */
const keptUnlessStopping = async (items: QueueItem[]): Promise<QueueItem[]> => {
  if (!stopping) return items;
  await Promise.all(
    items.map((item) => {
      return releaseItem({ item });
    })
  );
  return [];
};

const claimBatch = async (args: DrainArgs): Promise<Held[]> => {
  const { queue } = args;
  const consumer = consumerOf(queue);
  const claiming = reserved.get(queue.name) ?? 0;
  const limit = effectiveClaimLimit({
    batch: args.limit ?? consumer.worker.batch(),
    concurrency: consumer.worker.concurrency?.(),
    inFlight: heldItemCount({ queue }) + claiming,
  });
  reserved.set(queue.name, claiming + limit);
  try {
    const claimed = await claimItems({ queue, limit, now: args.now });
    consumer.onPolled?.({ at: (args.now ?? new Date()).getTime() });
    const items = await keptUnlessStopping(claimed);
    const batch = items.map((item) => {
      return { consumer, item };
    });
    for (const entry of batch) held.add(entry);
    return batch;
  } catch (error) {
    log('claimBatch: queue=%s failed %o', queue.name, loggableError(error));
    return [];
  } finally {
    reserved.set(queue.name, (reserved.get(queue.name) ?? 0) - limit);
    args.onClaimed?.();
  }
};

const trackedClaim = async (args: DrainArgs): Promise<Held[]> => {
  const claim = claimBatch(args);
  claims.add(claim);
  try {
    return await claim;
  } finally {
    claims.delete(claim);
  }
};

const drainBatch = async (args: DrainArgs): Promise<number> => {
  const batch = await trackedClaim(args);
  await Promise.all(
    batch.map(async (entry) => {
      await runAsJob(() => {
        return runItem({ ...entry, now: args.now });
      });
      held.delete(entry);
      args.onSettled?.({ item: entry.item });
    })
  );
  return batch.length;
};

/**
 * Claims one batch and drives each item to its outcome, together. Returns how
 * many it claimed. A failed claim or handler never rejects it.
 */
export const drainQueue = async (args: DrainArgs): Promise<number> => {
  if (stopping) return 0;
  const drain = drainBatch(args);
  drains.add(drain);
  try {
    return await drain;
  } finally {
    drains.delete(drain);
  }
};

/**
 * A drain that goes on with each thread it frees, rather than at the next tick.
 * A claim in progress may hold every slot and have read before the item this
 * drain is for was committed, so the queue is drained again: once, after the
 * last claim in progress. After each, overlapping claims would restart one
 * another for good.
 */
const workQueue = (queue: Queue): Promise<number> => {
  if ((reserved.get(queue.name) ?? 0) > 0) missed.add(queue.name);
  return drainQueue({
    queue,
    onClaimed: () => {
      if (reserved.get(queue.name)) return;
      if (missed.delete(queue.name)) void workQueue(queue);
    },
    onSettled: ({ item }) => {
      if (item.thread !== null) void workQueue(queue);
    },
  });
};

/**
 * Drains `queue` now rather than at the next tick, detached from the caller.
 * Call it once the enqueue has committed. Whether this process runs the queue.
 */
export const kickQueue = (args: { queue: Queue }): boolean => {
  const { disabledEnv } = consumerOf(args.queue).worker;
  if (disabledEnv && process.env[disabledEnv] === 'true') return false;
  outliveCaller(() => {
    void workQueue(args.queue);
  });
  return true;
};

const pollQueues = async (consumers: QueueConsumer[]): Promise<void> => {
  const now = new Date();
  const names = consumers.map(({ queue }) => {
    return queue.name;
  });
  try {
    const withWork = await queuesWithWork({ names, now });
    for (const { onPolled, queue } of consumers) {
      // A claim reports its own poll.
      if (withWork.has(queue.name)) void workQueue(queue);
      else onPolled?.({ at: now.getTime() });
    }
  } catch (error) {
    log('pollQueues: failed %o', loggableError(error));
  }
};

/**
 * Starts the one worker: each registered queue is polled on its interval, and
 * claimed from when the poll finds it has work.
 */
export const startQueueWorker = (): void => {
  stopping = false;
  if (clock) return;
  const polled = registeredConsumers()
    .filter(({ worker }) => {
      if (worker.disabledEnv && process.env[worker.disabledEnv] === 'true') {
        return false;
      }
      return worker.active?.() ?? true;
    })
    .map((consumer) => {
      const { intervalEnv, intervalMs } = consumer.worker;
      return {
        consumer,
        intervalMs: resolveIntervalMs({
          envVar: intervalEnv,
          defaultIntervalMs: intervalMs,
        }),
      };
    });
  log('startQueueWorker: polling %d queue(s)', polled.length);
  clock = startClock({
    polled,
    tick: (consumers) => {
      const tick = pollQueues(consumers);
      ticks.add(tick);
      void tick.finally(() => {
        ticks.delete(tick);
      });
    },
  });
};

const settledWithin = async (timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([Promise.allSettled([...ticks, ...drains]), timeout]);
  clearTimeout(timer);
};

/**
 * Stops claiming and waits up to `timeoutMs` for what is running, and past it
 * for each claim in progress, which gives back what it took. Items still
 * running then are released for another worker where an interrupted one repeats,
 * and left to their lease where it does not. Returns how many were still
 * running.
 */
export const stopQueueWorker = async (args: {
  timeoutMs: number;
}): Promise<number> => {
  stopping = true;
  clock?.stop();
  clock = undefined;
  await settledWithin(args.timeoutMs);
  await Promise.allSettled([...claims]);

  const remaining = [...held];
  await Promise.all(
    remaining.map(async ({ consumer, item }) => {
      if (consumer.queue.onInterrupted !== 'repeat') return;
      await releaseItem({ item });
    })
  );
  log('stopQueueWorker: %d item(s) still running', remaining.length);
  return remaining.length;
};

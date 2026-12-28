/**
 * Durable background work for any module: one table, one worker.
 *
 * ```ts
 * // What it is: enough to enqueue.
 * export const reminders = {
 *   name: 'reminders',
 *   attempts: 5,
 *   onInterrupted: 'repeat',
 *   leaseTtlMs: () => 60_000,
 * } satisfies Queue;
 *
 * // What runs it, in a module `lib/queues.ts` imports.
 * registerQueue({
 *   queue: reminders,
 *   handle: async ({ item }) => { … },
 *   retryDelayMs: ({ failures }) => 1000 * 2 ** failures,
 *   onFailed: async ({ item, error }) => { … },
 *   worker: { batch: () => 10, intervalMs: 5000 },
 * });
 *
 * await enqueue({ queue: reminders, payload, thread, transaction });
 * kickQueue({ queue: reminders }); // once committed
 * ```
 *
 * - **At least once.** An item is run by one worker at a time, under a lease
 *   renewed while its handler runs. One whose worker died is claimed again when
 *   the lease lapses, and a holder that lost its item settles nothing.
 * - **Threads.** Items of one thread run one at a time, in the order their
 *   enqueues committed, retries and delays included; a failed item lets the
 *   thread go on. Different threads run in parallel.
 * - **An effect that must not repeat.** A handler about to bill a call or run a
 *   tool that acts on the world calls {@link startEffect} first. Interrupted
 *   before it, the item runs again; after it, the item ends through `onFailed`,
 *   which states the failure.
 * - **Steps that must not repeat.** A handler of several writes records each in
 *   the item with {@link saveProgress}, in the write's own transaction, and an
 *   interrupted one goes on from there.
 * - **An outcome for every item.** Done, it is deleted; its attempts over, the
 *   queue's `onFailed` runs and the item stays, marked failed. Only its own
 *   module discards one.
 *
 * It knows no other module: a condition on what is due and a cap are SQL the
 * registering module passes in (`tests/harness/queueBoundary.test.mjs`).
 */
export { claimItems, INTERRUPTED } from './claim';
export {
  countItems,
  discardItems,
  enqueue,
  enqueueMany,
  HELD_UNTIL,
  releaseHeldItems,
  replaceItem,
  wakeItems,
} from './items';
export { registerQueue } from './registry';
export {
  completeItem,
  renewLease,
  retryItem,
  saveProgress,
  startEffect,
} from './settle';
export {
  holdsClaimFrom,
  type QueueReport,
  queueStats,
  queueStatsBy,
} from './stats';
export type { EnqueuedItem, Queue, QueueClaim, QueueItem } from './types';
export { doublingRetryDelayMs } from './types';
export {
  drainQueue,
  effectiveClaimLimit,
  heldItemCount,
  kickQueue,
  startQueueWorker,
  stopQueueWorker,
} from './worker';

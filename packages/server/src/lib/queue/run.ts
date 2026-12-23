import createDebug from 'debug';

import { holdLease } from '../leases';
import { loggableError } from '../loggableError';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from '../storedError';
import {
  completeItem,
  failItem,
  hasStartedEffect,
  recordLastFailure,
  renewLease,
  retryItem,
} from './settle';
import {
  hasLastHandler,
  type LimitedConsumer,
  type QueueConsumer,
  type QueueItem,
} from './types';

const log = createDebug('naturali-engine:queue');

// Two renewals may be lost before the item is handed over.
const RENEWALS_PER_LEASE = 3;

type RunArgs = { consumer: QueueConsumer; item: QueueItem; now?: Date };

const nextAttemptAt = (
  args: RunArgs & { failures: number; error: StoredError | null }
): Date => {
  const { error, failures } = args;
  const delay = args.consumer.retryDelayMs({ failures, error });
  return new Date((args.now ?? new Date()).getTime() + delay);
};

/** Runs the queue's last handler, then records the item as failed. */
const giveUp = async (
  args: RunArgs & { consumer: LimitedConsumer; error: StoredError }
) => {
  const { consumer, error, item } = args;
  try {
    await consumer.onFailed({ item, error });
  } catch (error_) {
    log(
      'giveUp: last handler failed %s %o',
      item.publicId,
      loggableError(error_)
    );
    const availableAt = nextAttemptAt({ ...args, failures: item.failures });
    await retryItem({ item, availableAt });
    return;
  }
  await failItem({ item, payload: consumer.failedPayload?.(item.payload) });
};

/** The consumer to give the item up to, once its failures reach the limit. */
const lastConsumer = (args: {
  consumer: QueueConsumer;
  failures: number;
}): LimitedConsumer | null => {
  const { consumer, failures } = args;
  if (!hasLastHandler(consumer)) return null;
  return failures >= consumer.queue.attempts ? consumer : null;
};

type Failure = {
  error: StoredError;
  /** No later attempt can end otherwise. */
  final: boolean;
};

const attempt = async (args: RunArgs): Promise<Failure | null> => {
  const { consumer, item } = args;
  try {
    await consumer.handle({ item });
    return null;
  } catch (error) {
    return {
      error: toStoredError({
        error,
        opaque: INTERNAL_FAILURE,
        label: `queue ${consumer.queue.name}`,
      }),
      final: hasLastHandler(consumer) && consumer.isFinal?.(error) === true,
    };
  }
};

const runHeld = async (args: RunArgs): Promise<void> => {
  const { consumer, item } = args;
  // Its attempts ended with no last handler finished: an interruption, or a
  // last handler that threw.
  const spent = lastConsumer({ consumer, failures: item.failures });
  if (spent && item.error) {
    await giveUp({ ...args, consumer: spent, error: item.error });
    return;
  }

  const failure = await attempt(args);
  if (failure === null) {
    if (await completeItem({ item })) await consumer.onCompleted?.({ item });
    return;
  }

  const { error } = failure;
  const failures = item.failures + 1;
  const effectStarted = await hasStartedEffect({ item });
  const last = lastConsumer({
    consumer,
    failures: effectStarted || failure.final ? Infinity : failures,
  });
  if (!last) {
    const availableAt = nextAttemptAt({ ...args, failures, error });
    await retryItem({ item, availableAt, failure: { failures, error } });
    return;
  }
  if (!(await recordLastFailure({ item, failures, error }))) return;
  await giveUp({
    ...args,
    consumer: last,
    item: { ...item, failures, effectStarted },
    error,
  });
};

/**
 * Drives one claimed item to its outcome, its lease held throughout. Never
 * rejects: an outcome that cannot be written leaves the lease to lapse.
 */
export const runItem = async (args: RunArgs): Promise<void> => {
  const { item } = args;
  const { queue } = args.consumer;
  const lease = holdLease({
    intervalMs: Math.max(
      1,
      Math.floor(queue.leaseTtlMs() / RENEWALS_PER_LEASE)
    ),
    renew: () => {
      return renewLease({ queue, item });
    },
    onLost: () => {
      log('runItem: lost %s', item.publicId);
    },
    onError: (error) => {
      log('runItem: renewal failed %s %o', item.publicId, loggableError(error));
    },
  });
  try {
    await runHeld(args);
  } catch (error) {
    log('runItem: unsettled %s %o', item.publicId, loggableError(error));
  } finally {
    lease.release();
  }
};

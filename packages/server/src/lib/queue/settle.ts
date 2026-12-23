import { Op } from '@ttoss/postgresdb';

import { db } from '../../db';
import type { Transaction } from '../dbTransaction';
import { leaseExpiry } from '../leases';
import type { StoredError } from '../storedError';
import type { LimitedQueue, Queue, QueueClaim } from './types';

/**
 * The item, while `claim` is still its latest: every settlement writes through
 * this condition, so a holder whose item was handed over changes nothing.
 */
const heldBy = (claim: QueueClaim) => {
  return {
    id: claim.id,
    attempts: claim.attempts,
    claimedAt: { [Op.ne]: null },
    failedAt: null,
  };
};

const updateHeld = async (args: {
  item: QueueClaim;
  values: Record<string, unknown>;
  transaction?: Transaction;
}): Promise<boolean> => {
  const [updated] = await db.QueueItem.update(args.values, {
    where: heldBy(args.item),
    transaction: args.transaction,
  });
  return updated > 0;
};

/** Each settlement answers whether the caller still held the item. */
export const completeItem = async (args: {
  item: QueueClaim;
  /** Ends the item together with what it leaves, such as the next item. */
  transaction?: Transaction;
}): Promise<boolean> => {
  const deleted = await db.QueueItem.destroy({
    where: heldBy(args.item),
    transaction: args.transaction,
  });
  return deleted > 0;
};

/**
 * Records in the item how far its handler got, for the next attempt to go on
 * from. In the transaction of the step it records, so both commit or neither:
 * roll it back when this answers false, for another worker has the item.
 */
export const saveProgress = async (args: {
  item: QueueClaim;
  payload: Record<string, unknown>;
  transaction?: Transaction;
}): Promise<boolean> => {
  const { item, payload, transaction } = args;
  return updateHeld({ item, values: { payload }, transaction });
};

export const renewLease = async (args: {
  queue: Queue;
  item: QueueClaim;
  now?: Date;
}): Promise<boolean> => {
  const leaseExpiresAt = leaseExpiry({
    ttlMs: args.queue.leaseTtlMs(),
    now: args.now?.getTime(),
  });
  return updateHeld({ item: args.item, values: { leaseExpiresAt } });
};

/** Gives the item back, claimable at `availableAt`, in its place in the thread. */
export const retryItem = async (args: {
  item: QueueClaim;
  availableAt: Date;
  /** Recorded when this attempt failed; omitted, the attempt costs nothing. */
  failure?: { failures: number; error: StoredError };
  /** What the item keeps of its payload; all of it when omitted. */
  payload?: Record<string, unknown>;
  /** Gives the item back together with what the attempt leaves on its record. */
  transaction?: Transaction;
}): Promise<boolean> => {
  const { payload } = args;
  return updateHeld({
    item: args.item,
    values: {
      claimedAt: null,
      leaseExpiresAt: null,
      availableAt: args.availableAt,
      ...args.failure,
      ...(payload && { payload }),
    },
    transaction: args.transaction,
  });
};

/**
 * Records that the item is about to do what must not happen twice (a billed
 * call, a tool that acts on the world). From here on, an interruption or a
 * throw ends the item through its queue's `onFailed`; the handler never runs
 * again. Throws where another worker took the item, so the effect is not
 * started by both. An unlimited queue never ends an item, so it has none.
 */
export const startEffect = async (args: {
  queue: LimitedQueue;
  item: QueueClaim;
  /** What the item keeps of its payload from here on; all of it when omitted. */
  payload?: Record<string, unknown>;
}): Promise<void> => {
  const { payload } = args;
  const values = { effectStartedAt: new Date(), ...(payload && { payload }) };
  if (await updateHeld({ item: args.item, values })) return;
  throw new Error(
    `An item of queue '${args.queue.name}' was taken by another worker.`
  );
};

export const hasStartedEffect = async (args: {
  item: QueueClaim;
}): Promise<boolean> => {
  const started = await db.QueueItem.count({
    where: { id: args.item.id, effectStartedAt: { [Op.ne]: null } },
  });
  return started > 0;
};

/**
 * Gives back an item this process will not finish, at no cost in attempts. One
 * whose effect started stays held, for its lapsed lease to tell.
 */
export const releaseItem = async (args: {
  item: QueueClaim;
}): Promise<void> => {
  await db.QueueItem.update(
    { claimedAt: null, leaseExpiresAt: null, availableAt: new Date() },
    { where: { ...heldBy(args.item), effectStartedAt: null } }
  );
};

/** Records the failure that ended the attempts, keeping the item held. */
export const recordLastFailure = async (args: {
  item: QueueClaim;
  failures: number;
  error: StoredError;
}): Promise<boolean> => {
  const { error, failures } = args;
  return updateHeld({ item: args.item, values: { failures, error } });
};

/** Ends the item as failed: never claimed again, kept as the record. */
export const failItem = async (args: {
  item: QueueClaim;
  /** What the record keeps of the payload; all of it when omitted. */
  payload?: Record<string, unknown>;
}): Promise<boolean> => {
  const { item, payload } = args;
  return updateHeld({
    item,
    values: { failedAt: new Date(), ...(payload && { payload }) },
  });
};

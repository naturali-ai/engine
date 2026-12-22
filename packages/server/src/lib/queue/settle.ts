import { Op } from '@ttoss/postgresdb';

import { db } from '../../db';
import { leaseExpiry } from '../leases';
import type { StoredError } from '../storedError';
import type { Queue, QueueClaim } from './types';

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
}): Promise<boolean> => {
  const [updated] = await db.QueueItem.update(args.values, {
    where: heldBy(args.item),
  });
  return updated > 0;
};

/** Each settlement answers whether the caller still held the item. */
export const completeItem = async (args: {
  item: QueueClaim;
}): Promise<boolean> => {
  const deleted = await db.QueueItem.destroy({ where: heldBy(args.item) });
  return deleted > 0;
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
}): Promise<boolean> => {
  return updateHeld({
    item: args.item,
    values: {
      claimedAt: null,
      leaseExpiresAt: null,
      availableAt: args.availableAt,
      ...args.failure,
    },
  });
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
}): Promise<boolean> => {
  return updateHeld({ item: args.item, values: { failedAt: new Date() } });
};

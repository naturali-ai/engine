import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { DomainError } from '../errors';
import type { OwnStoredError } from './storedError';

/**
 * What deleting a subscriber does with the subscriptions its gateway will
 * renew. Deleting them cancels nothing there, so the person stays charged.
 */
export const ACTIVE_SUBSCRIPTIONS = ['refuse', 'delete'] as const;

export type ActiveSubscriptions = (typeof ACTIVE_SUBSCRIPTIONS)[number];

type Subscriber = { actorDbId: number } | { actorGroupDbId: number };

/** An actor's row, and those joined into it, which are deleted with it. */
const subscriberWhere = async (subscriber: Subscriber) => {
  if ('actorGroupDbId' in subscriber) {
    return { actorGroupId: subscriber.actorGroupDbId };
  }
  const { actorDbId } = subscriber;
  const joined = await db.Actor.findAll({
    where: { mergedIntoId: actorDbId },
    attributes: ['id'],
  });
  return {
    actorId: [
      actorDbId,
      ...joined.map((row) => {
        return row.id as number;
      }),
    ],
  };
};

/** Why deleting the subscriber is refused: a subscription not ended, with no end set. */
export const findRenewalBlocker = async (args: {
  /** The subscriber as the refusal names it. */
  label: string;
  subscriber: Subscriber;
}): Promise<OwnStoredError | null> => {
  const rows = await db.Subscription.findAll({
    where: {
      ...(await subscriberWhere(args.subscriber)),
      status: { [Op.ne]: 'ended' },
      endsAt: null,
    },
    attributes: ['publicId'],
    order: [['id', 'ASC']],
  });
  if (rows.length === 0) return null;
  const ids = rows.map((row) => {
    return row.publicId;
  });
  return {
    code: 'SUBSCRIPTION_ACTIVE',
    message: `${args.label} has ${ids.length} subscription(s) its gateway will renew, which deleting it does not cancel there.`,
    meta: { subscription_ids: ids },
  };
};

export const assertNoBlocker = (blocker: OwnStoredError | null): void => {
  if (blocker) {
    throw new DomainError(blocker.code, blocker.message, blocker.meta);
  }
};

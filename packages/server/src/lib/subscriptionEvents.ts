/**
 * The one writer of a subscription: its gateway's events, each applied once
 * and never over a newer one.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import { lockForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';
import {
  readSubscriptionEvent,
  refuseField,
  type SubscriptionEventBody,
  type SubscriptionEventInput,
} from './subscriptionEventShape';
import {
  emitSubscriptionEvent,
  type MappedSubscription,
  readWrittenSubscription,
} from './subscriptions';

const log = createDebug('naturali-engine:subscriptions');

type SubscriptionRow = InstanceType<typeof db.Subscription>;

/**
 * What an event did: it changed the subscription, its id was already
 * received, or a newer event had been applied.
 */
export type SubscriptionEventOutcome = 'applied' | 'replayed' | 'outdated';

type SubscriberColumns = Pick<SubscriptionRow, 'actorId' | 'actorGroupId'>;

const subscriberColumns = async (args: {
  projectId: number;
  subscriber: SubscriptionEventInput['subscriber'];
  transaction: Transaction;
}): Promise<SubscriberColumns> => {
  const { projectId, subscriber, transaction } = args;
  const { type, publicId } = subscriber;
  if (type === 'actor') {
    const actor = await findActor({
      where: { publicId, projectId },
      transaction,
    });
    if (!actor) {
      throw new DomainError(
        'ACTOR_NOT_FOUND',
        `Actor '${publicId}' not found.`
      );
    }
    return { actorId: actor.id as number, actorGroupId: null };
  }
  const group = await db.ActorGroup.findOne({
    where: { publicId, projectId },
    transaction,
  });
  if (!group) {
    throw refuseField({
      field: 'actor_group_id',
      message: `'${publicId}' does not reference an actor group in this project.`,
    });
  }
  return { actorId: null, actorGroupId: group.id as number };
};

const planIdOf = async (args: {
  projectId: number;
  planId: string;
  transaction: Transaction;
}): Promise<number> => {
  const { projectId, planId, transaction } = args;
  const plan = await db.Plan.findOne({
    where: { publicId: planId, projectId },
    attributes: ['id'],
    transaction,
  });
  if (plan) return plan.id as number;
  throw refuseField({
    field: 'plan_id',
    message: `'${planId}' does not reference a plan in this project.`,
  });
};

/** A reference names one subscriber: usage and access never change hands. */
const assertSameSubscriber = (args: {
  row: SubscriptionRow;
  subscriber: SubscriberColumns;
}): void => {
  const { row, subscriber } = args;
  if (
    row.actorId === subscriber.actorId &&
    row.actorGroupId === subscriber.actorGroupId
  ) {
    return;
  }
  throw refuseField({
    field: 'external_reference',
    message: 'names the subscription of another subscriber.',
  });
};

/**
 * Whether a newer event is applied already. Gateways date events by the
 * second: of two at one time, the end stands whichever arrives last.
 */
const isOutdated = (args: {
  row: SubscriptionRow;
  event: SubscriptionEventInput;
}): boolean => {
  const { row, event } = args;
  const ahead = row.lastEventAt.getTime() - event.occurredAt.getTime();
  if (ahead !== 0) return ahead > 0;
  return row.status === 'ended' && event.status !== 'ended';
};

/** Since when it is past due: an event that keeps it so starts no new grace. */
const pastDueSince = (args: {
  row: SubscriptionRow | null;
  event: SubscriptionEventInput;
}): Date | null => {
  const { row, event } = args;
  if (event.status !== 'past_due') return null;
  return row?.pastDueSince ?? event.occurredAt;
};

const applyLocked = async (args: {
  projectId: number;
  event: SubscriptionEventInput;
  transaction: Transaction;
}): Promise<{
  row: SubscriptionRow;
  outcome: SubscriptionEventOutcome;
  created: boolean;
}> => {
  const { projectId, event, transaction } = args;
  const { externalReference, eventId, occurredAt } = event;
  const row = await db.Subscription.findOne({
    where: { projectId, externalReference },
    transaction,
  });
  const received =
    row &&
    (await db.SubscriptionEvent.findOne({
      where: { subscriptionId: row.id, eventId },
      transaction,
    }));
  // Before anything it names is read: what it names may be gone since.
  if (row && received) return { row, outcome: 'replayed', created: false };
  const subscriber = await subscriberColumns({
    projectId,
    subscriber: event.subscriber,
    transaction,
  });
  if (row) assertSameSubscriber({ row, subscriber });
  const applied = !row || !isOutdated({ row, event });
  const values = {
    planId: await planIdOf({
      projectId,
      planId: event.planId,
      transaction,
    }),
    status: event.status,
    pastDueSince: pastDueSince({ row, event }),
    currentPeriodStart: event.currentPeriodStart,
    currentPeriodEnd: event.currentPeriodEnd,
    endsAt: event.endsAt,
    lastEventAt: occurredAt,
  };
  const written = row
    ? await (applied ? row.update(values, { transaction }) : row)
    : await db.Subscription.create(
        { projectId, externalReference, ...subscriber, ...values },
        { transaction }
      );
  await db.SubscriptionEvent.create(
    { subscriptionId: written.id, eventId, occurredAt, applied },
    { transaction }
  );
  return {
    row: written,
    outcome: applied ? 'applied' : 'outdated',
    created: row === null,
  };
};

/** The project's events are serialized, so none is applied over a newer one. */
export const applySubscriptionEvent = async (args: {
  projectId: number;
  body: SubscriptionEventBody;
}): Promise<{
  outcome: SubscriptionEventOutcome;
  subscription: MappedSubscription;
}> => {
  const { projectId, body } = args;
  const now = new Date();
  const event = readSubscriptionEvent({ body, now });
  const { row, outcome } = await db.sequelize.transaction(
    async (transaction) => {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction,
        namespace: 'projectSubscriptions',
        id: projectId,
      });
      const result = await applyLocked({ projectId, event, transaction });
      if (result.outcome === 'applied') {
        const type = result.created
          ? 'subscriptions.created'
          : 'subscriptions.updated';
        await emitSubscriptionEvent({
          type,
          row: result.row,
          now,
          transaction,
        });
      }
      return result;
    }
  );
  log('applySubscriptionEvent: %s %s', row.publicId, outcome);
  return { outcome, subscription: await readWrittenSubscription({ row, now }) };
};

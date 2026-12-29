import createDebug from 'debug';

import { db } from '../db';
import { findActor } from './actorResolution';
import type { EndUserPayer } from './actorSpendBindings';
import type { Transaction } from './dbTransaction';
import { PLAN_STATE_COLUMNS } from './planColumns';
import type { PlanState } from './planShape';

const log = createDebug('naturali-engine:subscriptionState');

/** What a gateway reports of a subscription. */
export const SUBSCRIPTION_STATUSES = [
  'active',
  'past_due',
  'paused',
  'ended',
] as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

type SubscriptionRow = InstanceType<typeof db.Subscription>;

const pastDueState = (args: {
  since: Date | null;
  gracePeriodSeconds: number;
  now: Date;
}): PlanState => {
  const { since, gracePeriodSeconds, now } = args;
  if (!since) return 'past_due';
  const until = since.getTime() + gracePeriodSeconds * 1000;
  return now.getTime() < until ? 'active' : 'past_due';
};

/**
 * The plan's state a subscription is under at `now`: past due is `active`
 * through the plan's grace period, and a paused one is served as an ended one.
 */
export const planStateOf = (args: {
  subscription: Pick<SubscriptionRow, 'status' | 'pastDueSince' | 'plan'>;
  now: Date;
}): PlanState => {
  const { subscription, now } = args;
  if (subscription.status === 'active') return 'active';
  if (subscription.status !== 'past_due') return 'ended';
  return pastDueState({
    since: subscription.pastDueSince,
    gracePeriodSeconds: subscription.plan.gracePeriodSeconds,
    now,
  });
};

export type SubscriptionTerms = {
  id: number;
  publicId: string;
  projectId: number;
  planPublicId: string;
  quotas: InstanceType<typeof db.Plan>['activeQuotas'];
  policyIds: string[];
};

/** Whoever a call is under the subscription of: who pays for it. */
export type Subscriber = Pick<EndUserPayer, 'type' | 'publicId'>;

/** The rows of a subscriber, `null` for one that does not exist. */
const subscriberWhere = async (args: {
  subscriber: Subscriber;
  transaction?: Transaction;
}): Promise<{ actorId: number } | { actorGroupId: number } | null> => {
  const { subscriber, transaction } = args;
  const { type, publicId } = subscriber;
  if (type === 'actor') {
    const actor = await findActor({ where: { publicId }, transaction });
    return actor && { actorId: Number(actor.id) };
  }
  const group = await db.ActorGroup.findOne({
    where: { publicId },
    attributes: ['id'],
    transaction,
  });
  return group && { actorGroupId: Number(group.id) };
};

/**
 * The one reader of what a subscriber is under
 * (`tests/harness/subscriptionChokepoint.test.mjs`): the state its plan is in
 * now, read live, so an event and a plan's change apply to the next check
 * whole. Of several subscriptions, one not ended governs before an ended one,
 * then the latest.
 */
export const subscriptionTermsOf = async (args: {
  subscriber: Subscriber;
  now: Date;
  transaction?: Transaction;
}): Promise<SubscriptionTerms | null> => {
  const { subscriber, now, transaction } = args;
  const where = await subscriberWhere({ subscriber, transaction });
  if (!where) return null;
  const row = await db.Subscription.findOne({
    where,
    include: [{ model: db.Plan, as: 'plan', required: true }],
    order: [
      [db.sequelize.literal(`("Subscription"."status" = 'ended')`), 'ASC'],
      ['id', 'DESC'],
    ],
    transaction,
  });
  if (!row) return null;
  const state = planStateOf({ subscription: row, now });
  log('subscriptionTermsOf: %s under %s', row.publicId, state);
  const columns = PLAN_STATE_COLUMNS[state];
  return {
    id: row.id as number,
    publicId: row.publicId,
    projectId: row.projectId,
    planPublicId: row.plan.publicId,
    quotas: row.plan[columns.quotas],
    policyIds: row.plan[columns.policyIds],
  };
};

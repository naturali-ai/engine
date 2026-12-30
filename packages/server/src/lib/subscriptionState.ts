import createDebug from 'debug';

import { db } from '../db';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';
import { PLAN_STATE_COLUMNS } from './planColumns';
import type { PlanState } from './planShape';
import { type CallParties, type Subscriber, subscriberOf } from './subscriber';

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

type StateColumns = Pick<SubscriptionRow, 'status' | 'pastDueSince' | 'plan'>;

/** When the grace period a past due subscription is in ends; else null. */
const graceEndsAt = (args: {
  subscription: StateColumns;
  now: Date;
}): Date | null => {
  const { status, pastDueSince, plan } = args.subscription;
  if (status !== 'past_due' || !pastDueSince) return null;
  const until = pastDueSince.getTime() + plan.gracePeriodSeconds * 1000;
  return args.now.getTime() < until ? new Date(until) : null;
};

/**
 * The plan's state a subscription is under at `now`: past due is `active`
 * through the plan's grace period, and a paused one is served as an ended one.
 */
export const planStateOf = (args: {
  subscription: StateColumns;
  now: Date;
}): PlanState => {
  const { subscription } = args;
  if (subscription.status === 'active') return 'active';
  if (subscription.status !== 'past_due') return 'ended';
  return graceEndsAt(args) ? 'active' : 'past_due';
};

export type SubscriptionTerms = {
  id: number;
  publicId: string;
  projectId: number;
  subscriber: Subscriber;
  planPublicId: string;
  planState: PlanState;
  /** When time alone next changes what is answered here; null for never. */
  changesAt: Date | null;
  quotas: InstanceType<typeof db.Plan>['activeQuotas'];
  policyIds: string[];
  features: string[];
};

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
 * The one reader of what a call is under
 * (`tests/harness/subscriptionChokepoint.test.mjs`): the group's subscription
 * when it acts in one, else its actor's, with the state its plan is in
 * now, read live, so an event and a plan's change apply to the next check
 * whole. Of several subscriptions, one not ended governs before an ended one,
 * then the latest.
 */
export const subscriptionTermsOf = async (args: {
  parties: CallParties;
  now: Date;
  transaction?: Transaction;
}): Promise<SubscriptionTerms | null> => {
  const { now, transaction } = args;
  const subscriber = subscriberOf(args.parties);
  if (!subscriber) return null;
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
    subscriber,
    planPublicId: row.plan.publicId,
    planState: state,
    changesAt: graceEndsAt({ subscription: row, now }),
    quotas: row.plan[columns.quotas],
    policyIds: row.plan[columns.policyIds],
    features: row.plan[columns.features],
  };
};

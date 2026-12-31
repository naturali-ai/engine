import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { findActorGroupMembership } from './actorGroupContext';
import { actorGroupIdsOf } from './actorGroups';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';
import { paginatedList } from './pagination';
import { projectScopeWhere } from './projectScope';
import { emitLoadedRecordEvent } from './recordEvents';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import { planStateOf } from './subscriptionState';

const log = createDebug('naturali-engine:subscriptions');

export type SubscriptionRow = InstanceType<typeof db.Subscription> & {
  project: InstanceType<typeof db.Project>;
  plan: InstanceType<typeof db.Plan>;
};

const subscriptionIncludes = () => {
  return [
    { model: db.Project, as: 'project' },
    { model: db.Plan, as: 'plan' },
    { model: db.Actor, as: 'actor' },
    { model: db.ActorGroup, as: 'actorGroup' },
  ];
};

export const subscriptions = makeResourceAccessor<SubscriptionRow>({
  model: () => {
    return db.Subscription;
  },
  includes: subscriptionIncludes,
  label: 'Subscription',
});

const mapSubscription = (args: { row: SubscriptionRow; now: Date }) => {
  const { row, now } = args;
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'subscription', row }),
    project_id: row.project.publicId,
    plan_id: row.plan.publicId,
    actor_id: row.actor?.publicId ?? null,
    actor_group_id: row.actorGroup?.publicId ?? null,
    external_reference: row.externalReference,
    status: row.status,
    plan_state: planStateOf({ subscription: row, now }),
    past_due_since: row.pastDueSince,
    current_period_start: row.currentPeriodStart,
    current_period_end: row.currentPeriodEnd,
    ends_at: row.endsAt,
    last_event_at: row.lastEventAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedSubscription = ReturnType<typeof mapSubscription>;

/** A subscription a write holds, as `GET` answers it. */
export const readWrittenSubscription = async (args: {
  row: { id?: unknown };
  now: Date;
  transaction?: Transaction;
}): Promise<MappedSubscription> => {
  const { row, now, transaction } = args;
  return mapSubscription({
    row: await subscriptions.reload(row, { transaction }),
    now,
  });
};

/** Announces a change to a subscription, in the transaction that made it. */
export const emitSubscriptionEvent = async (args: {
  type: 'subscriptions.created' | 'subscriptions.updated';
  row: InstanceType<typeof db.Subscription>;
  now: Date;
  transaction: Transaction;
}): Promise<void> => {
  const { type, row, now, transaction } = args;
  await emitLoadedRecordEvent({
    transaction,
    type,
    projectId: row.projectId,
    resourceType: 'subscription',
    resourceId: row.publicId,
    load: () => {
      return readWrittenSubscription({ row, now, transaction });
    },
    place: () => {
      return {};
    },
  });
};

export const getSubscription = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedSubscription> => {
  const row = await subscriptions.getByPublicId(args);
  return mapSubscription({ row, now: new Date() });
};

/** Whether the actor subscribes, or is in the group that does. */
export const isSubscriptionOfActor = async (args: {
  id: string;
  actorId: string;
}): Promise<boolean> => {
  const row = await subscriptions.findByPublicId({ id: args.id });
  if (!row) return false;
  if (row.actor) return row.actor.publicId === args.actorId;
  if (!row.actorGroup) return false;
  const context = { group: row.actorGroup.publicId, actor: args.actorId };
  return (await findActorGroupMembership(context)) !== null;
};

/** The rows of `actorId`, its own and its groups', and of `actorGroupId`. */
const subscriberWhere = async (args: {
  actorId?: string;
  actorGroupId?: string;
}): Promise<Record<string | symbol, unknown>> => {
  const { actorId, actorGroupId } = args;
  const all: Record<string | symbol, unknown>[] = [];
  if (actorGroupId !== undefined) {
    const groups = await db.ActorGroup.findAll({
      where: { publicId: actorGroupId },
      attributes: ['id'],
    });
    all.push({
      actorGroupId: groups.map((group) => {
        return Number(group.id);
      }),
    });
  }
  if (actorId !== undefined) {
    const actor = await findActor({ where: { publicId: actorId } });
    all.push({
      [Op.or]: [
        { actorId: actor ? [Number(actor.id)] : [] },
        {
          actorGroupId: await actorGroupIdsOf({
            actorId: actor?.publicId ?? actorId,
          }),
        },
      ],
    });
  }
  return all.length === 0 ? {} : { [Op.and]: all };
};

export const listSubscriptions = async (args: {
  projectIds?: number[];
  actorId?: string;
  actorGroupId?: string;
  limit?: number;
  cursor?: string;
}) => {
  const { projectIds, actorId, actorGroupId, limit, cursor } = args;
  log('listSubscriptions: actor=%s group=%s', actorId, actorGroupId);
  const now = new Date();
  return paginatedList({
    limit,
    cursor,
    filters: { projectIds, actorId, actorGroupId },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(await subscriberWhere({ actorId, actorGroupId })),
    },
    order: [['createdAt', 'ASC']],
    model: db.Subscription,
    query: ({ where, limit, order }) => {
      return db.Subscription.findAll({
        where,
        include: subscriptionIncludes(),
        order,
        limit,
      }) as Promise<SubscriptionRow[]>;
    },
    map: (row) => {
      return mapSubscription({ row, now });
    },
  });
};

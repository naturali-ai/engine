import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { readsShowing } from 'src/lib/permissionCatalog';
import { applySubscriptionEvent } from 'src/lib/subscriptionEvents';
import type { SubscriptionEventBody } from 'src/lib/subscriptionEventShape';
import {
  getSubscription,
  isSubscriptionOfActor,
  listSubscriptions,
  subscriptions,
} from 'src/lib/subscriptions';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { makeItemRouteAuthorizer } from './resourceAccess';
import { namedListOwner } from './servedActor';

const subscriptionsRouter = new Router<Context>();

const subscriptionAccess = makeItemRouteAuthorizer({
  findScope: subscriptions.findScope,
  resourceType: 'subscription',
  shownBy: readsShowing({ module: 'subscriptions', noun: 'Subscription' }),
  param: 'subscription_id',
  label: 'Subscription',
  owner: { belongs: isSubscriptionOfActor },
});

subscriptionsRouter.get('/subscriptions', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds, actorId } = await resolveListScope({
    ctx,
    action: 'subscriptions:ListSubscriptions',
    resourceType: 'subscription',
    projectSelector: 'optional',
    owner: namedListOwner({
      ctx,
      actorId: parseStringQuery({ ctx, name: 'actor_id' }),
    }),
  });
  ctx.body = await listSubscriptions({
    projectIds,
    actorId,
    actorGroupId: parseStringQuery({ ctx, name: 'actor_group_id' }),
    ...parsePagination(ctx),
  });
});

subscriptionsRouter.post('/subscriptions/events', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as SubscriptionEventBody & {
    project_id?: string;
  };
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'subscriptions:ApplySubscriptionEvent',
    resourceType: 'subscription',
  });
  ctx.body = await applySubscriptionEvent({
    projectId: Number(projectId),
    body,
  });
});

subscriptionsRouter.get(
  '/subscriptions/:subscription_id',
  async (ctx: Context) => {
    const { projectIds } = await subscriptionAccess.authorizeRead({
      ctx,
      action: 'subscriptions:GetSubscription',
    });
    ctx.body = await getSubscription({
      projectIds,
      id: ctx.params.subscription_id,
    });
  }
);

export { subscriptionsRouter };

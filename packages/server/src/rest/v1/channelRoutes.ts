import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import type { ActionBody, ActionFields } from 'src/lib/channelActions';
import { channelRecords } from 'src/lib/channelRecords';
import {
  channelRouteRecords,
  createChannelRoute,
  deleteChannelRoute,
  getChannelRoute,
  listChannelRoutes,
  type RouteFields,
  updateChannelRoute,
} from 'src/lib/channelRoutes';
import { emptyPage } from 'src/lib/pagination';
import { readsShowing } from 'src/lib/permissionCatalog';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth } from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { compileReadPolicy } from './readPolicy';
import { authorizeResource } from './resourceAccess';
import { resourcePins } from './resourcePins';

/** A channel's routes, each named under it: `…/channel/<id>/channel_route/<route_id>`. */
const channelRoutesRouter = new Router<Context>();

const shownBy = readsShowing({
  module: 'channel-routes',
  noun: 'ChannelRoute',
});

const routePins = resourcePins({ listOperation: 'listChannelRoutes' });

const authorizeOnChannel = async (args: {
  ctx: Context;
  channelId: string;
  routeId?: string;
  action: string;
  onDenied: 'hide' | 'refuse';
}) => {
  return authorizeResource({
    ctx: args.ctx,
    scope: await channelRecords.findScope({ id: args.channelId }),
    resourceType: 'channel_route',
    parent: { type: 'channel', id: args.channelId },
    resourceId: args.routeId,
    missingId: args.routeId ?? args.channelId,
    label: args.routeId === undefined ? 'Channel' : 'Channel route',
    shownBy,
    action: args.action,
    onDenied: args.onDenied,
  });
};

const authorizeRoute = async (args: {
  ctx: Context;
  action: string;
  onDenied: 'hide' | 'refuse';
}) => {
  requireAuth(args.ctx);
  const routeId: string = args.ctx.params.channel_route_id;
  const route = await channelRouteRecords.findByPublicId({ id: routeId });
  if (!route?.channel) throw notFound({ noun: 'Channel route', id: routeId });
  const channelId = route.channel.publicId;
  const access = await authorizeOnChannel({ ...args, channelId, routeId });
  routePins.assertItem({
    ctx: args.ctx,
    item: { channel_id: channelId },
    notFound: () => {
      return notFound({ noun: 'Channel route', id: routeId });
    },
  });
  return { ...access, routeId, channelId };
};

type UpdateBody = Partial<ActionFields> & Partial<RouteFields>;
type CreateBody = ActionBody & Partial<RouteFields> & { channel_id: string };

/** The body's routing fields apart from its action's. */
const splitBody = <A extends Partial<ActionFields>>(
  body: A & Partial<RouteFields>
) => {
  const { surface, match, priority, active, ...action } = body;
  return { route: { surface, match, priority, active }, action };
};

channelRoutesRouter.get('/channel-routes', async (ctx: Context) => {
  requireAuth(ctx);
  const channelId = parseStringQuery({ ctx, name: 'channel_id' });
  if (channelId) {
    const channel = await channelRecords.findByPublicId({ id: channelId });
    const { projectPublicId } = await authorizeOnChannel({
      ctx,
      channelId,
      action: 'channel-routes:ListChannelRoutes',
      onDenied: 'hide',
    });
    const { where: policyWhere, hasAccess } = await compileReadPolicy({
      ctx,
      projectPublicId,
      projectIds: undefined,
      action: 'channel-routes:ListChannelRoutes',
      resourceType: 'channel_route',
      parent: {
        id: channelId,
        tags: null,
        systemTags: channel?.systemTags ?? null,
      },
    });
    ctx.body =
      hasAccess && channel
        ? await listChannelRoutes({
            projectIds: [channel.projectId],
            channelDbId: channel.id,
            policyWhere,
            ...parsePagination(ctx),
          })
        : emptyPage(parsePagination(ctx));
    return;
  }

  const { projectIds, projectPublicId } = await resolveListScope({
    ctx,
    action: 'channel-routes:ListChannelRoutes',
    resourceType: 'channel_route',
    resourceParent: { type: 'channel' },
    projectSelector: 'optional',
    owner: 'nobody',
  });
  const { where: policyWhere, hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'channel-routes:ListChannelRoutes',
    resourceType: 'channel_route',
  });
  ctx.body = hasAccess
    ? await listChannelRoutes({
        projectIds,
        policyWhere,
        ...parsePagination(ctx),
      })
    : emptyPage(parsePagination(ctx));
});

channelRoutesRouter.post('/channel-routes', async (ctx: Context) => {
  requireAuth(ctx);
  const { channel_id: channelId, ...body } = ctx.request.body as CreateBody;
  await authorizeOnChannel({
    ctx,
    channelId,
    action: 'channel-routes:CreateChannelRoute',
    onDenied: 'refuse',
  });
  const { route, action } = splitBody(body);
  ctx.status = 201;
  ctx.body = await createChannelRoute({
    channelId,
    route,
    action: { ...action, action: body.action },
    writer: ctx.authUser,
  });
});

channelRoutesRouter.get(
  '/channel-routes/:channel_route_id',
  async (ctx: Context) => {
    const { routeId } = await authorizeRoute({
      ctx,
      action: 'channel-routes:GetChannelRoute',
      onDenied: 'hide',
    });
    ctx.body = await getChannelRoute({ id: routeId });
  }
);

channelRoutesRouter.patch(
  '/channel-routes/:channel_route_id',
  async (ctx: Context) => {
    requireAuth(ctx);
    const { routeId } = await authorizeRoute({
      ctx,
      action: 'channel-routes:UpdateChannelRoute',
      onDenied: 'refuse',
    });
    ctx.body = await updateChannelRoute({
      id: routeId,
      ...splitBody(ctx.request.body as UpdateBody),
      writer: ctx.authUser,
    });
  }
);

channelRoutesRouter.delete(
  '/channel-routes/:channel_route_id',
  async (ctx: Context) => {
    const { channelId, projectPublicId, routeId } = await authorizeRoute({
      ctx,
      action: 'channel-routes:DeleteChannelRoute',
      onDenied: 'refuse',
    });
    // A `204` leaves the audit middleware no body to read the resource from.
    setAuditResourceHint(ctx, {
      projectPublicId,
      resourceSrn: projectSrn({
        projectId: projectPublicId,
        type: 'channel_route',
        id: routeId,
        parent: { type: 'channel', id: channelId },
      }),
      resourcePublicId: routeId,
    });
    await deleteChannelRoute({ id: routeId });
    ctx.status = 204;
  }
);

export { channelRoutesRouter };

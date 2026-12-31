import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { listChannelKinds } from 'src/lib/channelKinds';
import { channelRecords } from 'src/lib/channelRecords';
import {
  type ChannelDefaultBody,
  createChannel,
  deleteChannel,
  getChannel,
  listChannels,
  updateChannel,
} from 'src/lib/channels';
import { emptyPage } from 'src/lib/pagination';
import { readsShowing } from 'src/lib/permissionCatalog';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { compileReadPolicy } from './readPolicy';
import { makeItemRouteAuthorizer } from './resourceAccess';
import { registerSystemTagRoutes } from './tagRoutes';

const channelsRouter = new Router<Context>();

const channelAccess = makeItemRouteAuthorizer({
  findScope: channelRecords.findScope,
  resourceType: 'channel',
  shownBy: readsShowing({ module: 'channels', noun: 'Channel' }),
  param: 'channel_id',
  label: 'Channel',
  owner: 'nobody',
});

type UpdateBody = {
  config?: Record<string, unknown>;
  credentials?: Record<string, unknown>;
  default?: ChannelDefaultBody;
  active?: boolean;
  max_context_messages?: number | null;
  session_inactivity_ttl_seconds?: number | null;
};

type CreateBody = UpdateBody & {
  project_id?: string;
  kind: string;
  default: ChannelDefaultBody;
};

const settingsOf = (body: UpdateBody) => {
  return {
    config: body.config,
    credentials: body.credentials,
    active: body.active,
    maxContextMessages: body.max_context_messages,
    sessionInactivityTtlSeconds: body.session_inactivity_ttl_seconds,
  };
};

channelsRouter.get('/channel-kinds', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds, projectPublicId } = await resolveListScope({
    ctx,
    action: 'channels:ListChannelKinds',
    resourceType: 'channel',
    projectSelector: 'optional',
    owner: 'nobody',
  });
  const { hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'channels:ListChannelKinds',
    resourceType: 'channel',
  });
  // No project the credential reads channels of is no reach to any kind.
  ctx.body =
    hasAccess && projectIds?.length !== 0
      ? listChannelKinds(parsePagination(ctx))
      : emptyPage(parsePagination(ctx));
});

channelsRouter.get('/channels', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds, projectPublicId } = await resolveListScope({
    ctx,
    action: 'channels:ListChannels',
    resourceType: 'channel',
    projectSelector: 'optional',
    owner: 'nobody',
  });
  const { where: policyWhere, hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'channels:ListChannels',
    resourceType: 'channel',
  });
  ctx.body = hasAccess
    ? await listChannels({ projectIds, policyWhere, ...parsePagination(ctx) })
    : emptyPage(parsePagination(ctx));
});

channelsRouter.post('/channels', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as CreateBody;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'channels:CreateChannel',
    resourceType: 'channel',
  });
  ctx.status = 201;
  ctx.body = await createChannel({
    ...settingsOf(body),
    projectId: Number(projectId),
    kind: body.kind,
    default: body.default,
    writer: ctx.authUser,
  });
});

channelsRouter.get('/channels/:channel_id', async (ctx: Context) => {
  const { projectIds } = await channelAccess.authorizeRead({
    ctx,
    action: 'channels:GetChannel',
  });
  ctx.body = await getChannel({ projectIds, id: ctx.params.channel_id });
});

channelsRouter.patch('/channels/:channel_id', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await channelAccess.authorizeWrite({
    ctx,
    action: 'channels:UpdateChannel',
  });
  const body = ctx.request.body as UpdateBody;
  ctx.body = await updateChannel({
    ...settingsOf(body),
    default: body.default,
    projectIds,
    id: ctx.params.channel_id,
    writer: ctx.authUser,
  });
});

channelsRouter.delete('/channels/:channel_id', async (ctx: Context) => {
  const { projectIds, projectPublicId } = await channelAccess.authorizeWrite({
    ctx,
    action: 'channels:DeleteChannel',
  });
  const id: string = ctx.params.channel_id;
  // A `204` leaves the audit middleware no body to read the resource from.
  setAuditResourceHint(ctx, {
    projectPublicId,
    resourceSrn: projectSrn({
      projectId: projectPublicId,
      type: 'channel',
      id,
    }),
    resourcePublicId: id,
  });
  await deleteChannel({ projectIds, id });
  ctx.status = 204;
});

registerSystemTagRoutes({
  router: channelsRouter,
  path: '/channels/:channel_id/system-tags',
  resolve: async ({ ctx }) => {
    await channelAccess.authorizeWrite({
      ctx,
      action: 'channels:UpdateChannel',
    });
    const id: string = ctx.params.channel_id;
    return id;
  },
  action: 'channels:UpdateChannelSystemTags',
  target: ({ resource }) => {
    return { type: 'channel', publicId: resource };
  },
});

export { channelsRouter };

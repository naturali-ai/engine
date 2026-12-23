import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import type { ActionBody, ActionFields } from 'src/lib/channelActions';
import type { ChannelConnectionFields } from 'src/lib/channelDefinition';
import { importChannel } from 'src/lib/channelImport';
import type { RouteFields } from 'src/lib/channelRoutes';
import type { ChannelDefaultBody } from 'src/lib/channels';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { requireAdmin, requireAuth } from './helpers';

/** The operator's: a chosen id and credentials no provider checks. */
const channelImportsRouter = new Router<Context>();

type ImportBody = {
  project_id?: string;
  kind: string;
  connection: {
    routing_key: string;
    transport: ChannelConnectionFields['transport'];
    config: Record<string, unknown>;
    credentials: Record<string, unknown>;
    credentials_expire_at?: string | null;
    resume_state?: Record<string, unknown> | null;
  };
  default: ChannelDefaultBody;
  max_context_messages?: number | null;
  session_inactivity_ttl_seconds?: number | null;
  routes?: (ActionBody & Partial<RouteFields>)[];
  addresses?: (Partial<ActionFields> & {
    id: string;
    identifier: string;
    display_name?: string | null;
    actor_id: string | null;
    actor_bound: boolean;
    last_message_at?: string | null;
    last_message_key?: string | null;
  })[];
  conversations?: {
    address_id: string;
    thread?: string;
    agent_id: string;
    session_id: string | null;
    actor_id: string | null;
    state?: Record<string, unknown>;
  }[];
};

const dateOf = (args: {
  field: string;
  value: string | null | undefined;
}): Date | null => {
  if (args.value === null || args.value === undefined) return null;
  const date = new Date(args.value);
  if (!Number.isNaN(date.getTime())) return date;
  throw new DomainError(
    'VALIDATION_FAILED',
    `\`${args.field}\` must be a date-time or null.`,
    { field: args.field }
  );
};

const connectionOf = (body: ImportBody['connection']) => {
  return {
    routingKey: body.routing_key,
    transport: body.transport,
    config: body.config,
    credentials: body.credentials,
    credentialsExpireAt: dateOf({
      field: 'connection.credentials_expire_at',
      value: body.credentials_expire_at,
    }),
  };
};

const routeOf = (body: NonNullable<ImportBody['routes']>[number]) => {
  const { surface, match, priority, active, ...action } = body;
  return {
    route: {
      surface: surface ?? null,
      match: match ?? {},
      priority: priority ?? 0,
      active: active ?? true,
    },
    action,
  };
};

const addressOf = (body: NonNullable<ImportBody['addresses']>[number]) => {
  const {
    id,
    identifier,
    display_name: displayName = null,
    actor_id: actorId,
    actor_bound: actorBound,
    last_message_at: lastMessageAt,
    last_message_key: lastMessageKey = null,
    ...action
  } = body;
  return {
    id,
    identifier,
    displayName,
    actorId,
    actorBound,
    lastMessageAt: dateOf({ field: 'last_message_at', value: lastMessageAt }),
    lastMessageKey,
    action,
  };
};

const conversationOf = (
  body: NonNullable<ImportBody['conversations']>[number]
) => {
  return {
    addressId: body.address_id,
    thread: body.thread ?? '',
    agentId: body.agent_id,
    sessionId: body.session_id,
    actorId: body.actor_id,
    state: body.state ?? {},
  };
};

channelImportsRouter.put(
  '/channel-imports/:channel_id',
  async (ctx: Context) => {
    requireAuth(ctx);
    await requireAdmin(ctx, 'channel-imports:ImportChannel', null);
    const id: string = ctx.params.channel_id;
    const body = ctx.request.body as ImportBody;
    const { project_id: projectId } = body;
    if (!projectId) {
      throw new DomainError('VALIDATION_FAILED', '`project_id` is required.', {
        field: 'project_id',
      });
    }
    setAuditResourceHint(ctx, {
      projectPublicId: projectId,
      resourceSrn: projectSrn({
        projectId,
        type: 'channel',
        id,
      }),
      resourcePublicId: id,
    });
    ctx.body = await importChannel({
      id,
      projectId,
      kind: body.kind,
      connection: connectionOf(body.connection),
      resumeState: body.connection.resume_state ?? null,
      default: body.default,
      maxContextMessages: body.max_context_messages ?? null,
      sessionInactivityTtlSeconds: body.session_inactivity_ttl_seconds ?? null,
      routes: (body.routes ?? []).map(routeOf),
      addresses: (body.addresses ?? []).map(addressOf),
      conversations: (body.conversations ?? []).map(conversationOf),
      writer: ctx.authUser,
    });
  }
);

export { channelImportsRouter };

import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import { actingGroup } from 'src/lib/actorGroupContext';
import { agents } from 'src/lib/agentAccessor';
import { callerDenied } from 'src/lib/authorizationDenial';
import { idempotencyCallerOf } from 'src/lib/idempotencyCaller';
import { readsShowing } from 'src/lib/permissionCatalog';
import { readMaxContextMessages } from 'src/lib/sessionContextWindow';
import { createSession } from 'src/lib/sessionCreate';
import { createSessionRequestDigest } from 'src/lib/sessionCreateIdempotency';
import {
  deleteSession,
  findSessionAccess,
  getSession,
  listSessions,
  SESSION_STATUSES,
  updateSession,
} from 'src/lib/sessions';
import { projectSrn } from 'src/lib/srnNames';
import {
  readSystemTagQuery,
  readTagBag,
  readTagQuery,
  resourceTagCheck,
} from 'src/lib/tags';
import { setAuditResourceHint } from 'src/middleware/audit';
import { scopeSrn } from 'src/middleware/authProjectResolvers';

import {
  type AuthenticatedContext,
  parseEnumListQuery,
  parseNullableToolContextBody,
  parsePagination,
  requireAuth,
} from './helpers';
import { idempotencyKeyOf } from './idempotencyKey';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { compileReadPolicy, namedListParent } from './readPolicy';
import { authorizeResource, requireAllowed } from './resourceAccess';
import { resourcePins } from './resourcePins';
import {
  assertServedActorItem,
  namedListOwner,
  servedActorGroup,
  servedCreateActor,
} from './servedActor';
import { sessionSubResourcesRouter } from './sessionSubResources';
import { authorizeSharedUse } from './sharedAccess';
import { declareBodyTags, readBodySystemTags } from './tagRoutes';

export const sessionsRouter = new Router<Context>();

/**
 * Resolves a session by its (globally unique) id and authorizes the action
 * against the session's own name under its agent,
 * `srn:project/<project>/agent/<agent>/session/<session>`, carrying its tags
 * as evaluation context: an `iam:ResourceTag/<key>` condition matches only
 * once the session is loaded.
 *
 * Throws `DomainError` with codes:
 *  - `UNAUTHORIZED`       – no authenticated user
 *  - `FORBIDDEN`          – no policy allows the action on this session
 *  - `RESOURCE_NOT_FOUND` – session does not exist
 */
const sessionSrn = (args: {
  access: { projectPublicId: string; agentPublicId: string };
  sessionId: string;
}): string => {
  return projectSrn({
    projectId: args.access.projectPublicId,
    type: 'session',
    parent: { type: 'agent', id: args.access.agentPublicId },
    id: args.sessionId,
  });
};

/**
 * The pin `listSessions` declares (`agent_id`), confining every
 * `/sessions/{session_id}` route: a `builtin` tool presetting it reaches no
 * session of another agent, whatever action it calls.
 */
const sessionPins = resourcePins({ listOperation: 'listSessions' });

export const checkSessionAccess = async (
  ctx: Context,
  action: string
): Promise<{
  agentId: number;
  agentPublicId: string;
  conversationPublicId: string;
  projectId: number;
  projectPublicId: string;
  tags: Record<string, string> | null;
}> => {
  requireAuth(ctx);

  const missing = () => {
    return notFound({ noun: 'Session', id: ctx.params.session_id });
  };
  const found = await findSessionAccess({ sessionId: ctx.params.session_id });
  const access = sessionPins.assertItem({
    ctx,
    item: found && { ...found, agent_id: found.agentPublicId },
    notFound: missing,
  });
  assertServedActorItem({
    ctx,
    actorId: access.actorPublicId,
    notFound: missing,
  });

  await requireAllowed({
    ctx,
    check: {
      projectPublicId: access.projectPublicId,
      action,
      resource: sessionSrn({ access, sessionId: ctx.params.session_id }),
      ...resourceTagCheck({
        resourceType: 'session',
        tags: access.tags,
        systemTags: access.systemTags,
      }),
    },
    notFound: missing(),
  });

  return access;
};

// ── Create Session ───────────────────────────────────────────────────────

/**
 * The caller's own agent a session opens on, checked on that agent's
 * sessions, `…/agent/<agent_id>/session`.
 */
const resolveOwnAgentTarget = async (args: {
  ctx: Context;
  agentId: string;
}): Promise<{ projectId: number; agentId: number }> => {
  const { projectIds } = await authorizeResource({
    ctx: args.ctx,
    scope: await agents.findScope({ id: args.agentId }),
    resourceType: 'session',
    parent: { type: 'agent', id: args.agentId },
    shownBy: readsShowing({ module: 'agents', noun: 'Agent' }),
    action: 'agents:CreateSession',
    onDenied: 'refuse',
    label: 'Agent',
  });
  const agent = await agents.getByPublicId({ id: args.agentId, projectIds });
  return { projectId: agent.projectId, agentId: agent.id as number };
};

type CreateSessionRequest = Parameters<typeof createSession>[0];

/** The claim of a create that carries a key, on the caller's own keys. */
const createClaimOf = async (args: {
  ctx: AuthenticatedContext;
  request: CreateSessionRequest;
}): Promise<CreateSessionRequest['idempotency']> => {
  const key = idempotencyKeyOf(args.ctx);
  if (key === undefined) return undefined;
  return {
    key,
    caller: await idempotencyCallerOf(args.ctx.authUser),
    digest: createSessionRequestDigest(args.request),
  };
};

sessionsRouter.post('/sessions', async (ctx: Context) => {
  declareBodyTags(ctx);
  requireAuth(ctx);

  const body = ctx.request.body as {
    agent_id?: string;
    name?: string;
    tags?: unknown;
    actor_id?: string;
    actor_group_id?: string | null;
    auto_generate?: boolean;
    tool_context?: unknown;
    inactivity_ttl_seconds?: number;
    message_delay_seconds?: number | null;
    max_context_messages?: number | null;
  };
  const systemTags = await readBodySystemTags({
    ctx,
    action: 'agents:UpdateSessionSystemTags',
  });

  // A credential confined to a grantee project opens the session there, on an
  // agent shared with it.
  const shared = await authorizeSharedUse({
    ctx,
    resourceType: 'agent',
    resourceId: String(body.agent_id),
    action: 'agents:CreateSession',
  });
  const target = shared
    ? { projectId: shared.projectId, agentId: shared.resourceDbId }
    : await resolveOwnAgentTarget({ ctx, agentId: String(body.agent_id) });

  const request: CreateSessionRequest = {
    projectId: target.projectId,
    agentId: target.agentId,
    name: body.name,
    tags: readTagBag(body.tags),
    actorId: servedCreateActor({ ctx, actorId: body.actor_id }),
    actorGroupId: actingGroup({
      credential: body.actor_id ? servedActorGroup(ctx) : null,
      named: body.actor_group_id,
    }),
    autoGenerate: body.auto_generate,
    toolContext: parseNullableToolContextBody({
      raw: body.tool_context,
      reservedPrefix: 'refuse',
    }),
    inactivityTtlSeconds: body.inactivity_ttl_seconds,
    messageDelaySeconds: body.message_delay_seconds,
    maxContextMessages: readMaxContextMessages(body.max_context_messages),
    systemTags,
  };
  const { idempotent, ...session } = await createSession({
    ...request,
    idempotency: await createClaimOf({ ctx, request }),
  });

  ctx.status = idempotent ? 200 : 201;
  ctx.body = session;
});

// ── List Sessions ────────────────────────────────────────────────────────

sessionsRouter.get('/sessions', async (ctx: Context) => {
  requireAuth(ctx);

  const agentId = sessionPins.read(ctx, 'agent_id');
  const actorGroupId = parseStringQuery({ ctx, name: 'actor_group_id' });
  const tags = readTagQuery(ctx.query.tags);
  const systemTags = readSystemTagQuery(ctx.query.system_tags);

  const { projectIds, projectPublicId, actorId } = await resolveListScope({
    ctx,
    action: 'agents:ListSessions',
    resourceType: 'session',
    resourceParent: { type: 'agent', id: agentId },
    projectSelector: 'optional',
    owner: namedListOwner({
      ctx,
      actorId: parseStringQuery({ ctx, name: 'actor_id' }),
    }),
  });

  // A list authorizes before it has rows, so the policy is compiled into the
  // query instead: `iam:ResourceTag` conditions become JSONB predicates on the
  // same column `?tags=` reads.
  const compiled = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'agents:ListSessions',
    resourceType: 'session',
    parent: namedListParent(agentId),
  });
  if (!compiled.hasAccess) {
    throw callerDenied({
      authUser: ctx.authUser,
      action: 'agents:ListSessions',
      resource: scopeSrn({
        projectPublicId,
        resourceType: 'session',
        resourceParent: { type: 'agent', id: agentId },
      }),
    });
  }
  const policyWhere = compiled.where;

  ctx.body = await listSessions({
    projectIds,
    agentId,
    actorId,
    actorGroupId,
    statuses: parseEnumListQuery({
      ctx,
      name: 'status',
      allowed: SESSION_STATUSES,
    }),
    tags,
    systemTags,
    policyWhere,
    ...parsePagination(ctx),
  });
});

// ── Get Session ──────────────────────────────────────────────────────────

sessionsRouter.get('/sessions/:session_id', async (ctx: Context) => {
  const { agentId } = await checkSessionAccess(ctx, 'agents:GetSession');

  ctx.body = await getSession({
    agentId,
    sessionId: ctx.params.session_id,
    includeUsage: true,
  });
});

// ── Update Session ───────────────────────────────────────────────────────

sessionsRouter.patch('/sessions/:session_id', async (ctx: Context) => {
  const { agentId } = await checkSessionAccess(ctx, 'agents:UpdateSession');
  const systemTags = await readBodySystemTags({
    ctx,
    action: 'agents:UpdateSessionSystemTags',
  });

  const body = ctx.request.body as {
    name?: string | null;
    status?: string;
    auto_generate?: boolean;
    tool_context?: unknown;
    inactivity_ttl_seconds?: number;
    message_delay_seconds?: number | null;
    max_context_messages?: number | null;
  };

  ctx.body = await updateSession({
    agentId,
    sessionId: ctx.params.session_id,
    name: body.name,
    status: body.status,
    autoGenerate: body.auto_generate,
    toolContext: parseNullableToolContextBody({
      raw: body.tool_context,
      reservedPrefix: 'refuse',
    }),
    inactivityTtlSeconds: body.inactivity_ttl_seconds,
    messageDelaySeconds: body.message_delay_seconds,
    maxContextMessages: readMaxContextMessages(body.max_context_messages),
    systemTags,
  });
});

// ── Delete Session ───────────────────────────────────────────────────────

sessionsRouter.delete('/sessions/:session_id', async (ctx: Context) => {
  const { agentId, agentPublicId, projectPublicId } = await checkSessionAccess(
    ctx,
    'agents:DeleteSession'
  );

  // The success response is `204 No Content`, so the audit middleware has no
  // body to backfill the project/SRN from — hand it the resolved resource
  // before the delete runs (see `setAuditResourceHint`).
  setAuditResourceHint(ctx, {
    projectPublicId,
    resourceSrn: sessionSrn({
      access: { projectPublicId, agentPublicId },
      sessionId: ctx.params.session_id,
    }),
    resourcePublicId: ctx.params.session_id,
  });

  await deleteSession({
    agentId,
    sessionId: ctx.params.session_id,
  });

  ctx.status = 204;
});

// ── Sub-resources (messages, generate, tool-outputs, tags) ─────────────────

sessionsRouter.use(sessionSubResourcesRouter.routes());
sessionsRouter.use(sessionSubResourcesRouter.allowedMethods());

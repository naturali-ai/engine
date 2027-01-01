import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { createActor, findOrCreateActor } from 'src/lib/actorCreation';
import { deleteActor } from 'src/lib/actorDeletion';
import {
  linkActorIdentity,
  listActorIdentities,
  unlinkActorIdentity,
} from 'src/lib/actorIdentities';
import type { IdentitySource } from 'src/lib/actorIdentityStore';
import { ownerWrite } from 'src/lib/actorOwner';
import {
  getActor,
  listActors,
  resolveActorLinkedIds,
  updateActor,
  validateActorExclusivity,
} from 'src/lib/actors';
import { emptyPage } from 'src/lib/pagination';
import { principalFromAuthUser } from 'src/lib/principals';
import { ACTIVE_SUBSCRIPTIONS } from 'src/lib/subscriptionRenewals';
import { readTagBag, readTagQuery, type SystemTags } from 'src/lib/tags';
import { actorAsNamed } from 'src/middleware/currentActors';

import { authorizeActor } from './actorAccess';
import {
  type AuthenticatedContext,
  parsePagination,
  requireAuth,
  resolveWriteProjectId,
} from './helpers';
import { resolveListScope } from './listScope';
import { parseEnumQuery, parseStringQuery } from './queryParams';
import { compileReadPolicy } from './readPolicy';
import { servedActor, servedListOwner } from './servedActor';
import { declareBodyTags, readBodySystemTags } from './tagRoutes';

const actorsRouter = new Router<Context>();

/** An identity the request links is the caller's: the principal it names. */
const callerSource = (ctx: AuthenticatedContext): IdentitySource => {
  return { type: 'caller', principal: principalFromAuthUser(ctx.authUser) };
};

type CreateActorBody = {
  project_id?: string;
  name: string;
  external_id?: string;
  instructions?: string | null;
  agent_id?: string;
  chat_id?: string;
};

actorsRouter.get('/actors', async (ctx: Context) => {
  requireAuth(ctx);

  const externalId = parseStringQuery({ ctx, name: 'external_id' });
  const name = parseStringQuery({ ctx, name: 'name' });
  const agentId = parseStringQuery({ ctx, name: 'agent_id' });
  const chatId = parseStringQuery({ ctx, name: 'chat_id' });
  const conversationId = parseStringQuery({ ctx, name: 'conversation_id' });
  const ownerActorId = parseStringQuery({ ctx, name: 'owner_actor_id' });
  const tags = readTagQuery(ctx.query.tags);
  const { limit, cursor } = parsePagination(ctx);

  const { projectIds, projectPublicId, actorId } = await resolveListScope({
    ctx,
    action: 'actors:ListActors',
    resourceType: 'actor',
    projectSelector: 'optional',
    owner: servedListOwner(ctx),
  });

  const { where: policyWhere, hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'actors:ListActors',
    resourceType: 'actor',
  });
  if (!hasAccess) {
    ctx.body = emptyPage({ limit, cursor });
    return;
  }

  ctx.body = await listActors({
    projectIds,
    actorId,
    externalId,
    name,
    agentId,
    chatId,
    conversationId,
    ownerActorId,
    tags,
    policyWhere,
    limit,
    cursor,
  });
});

actorsRouter.get('/actors/:actor_id', async (ctx: Context) => {
  await authorizeActor({
    ctx,
    action: 'actors:GetActor',
  });

  ctx.body = await getActor({ id: ctx.params.actor_id });
});

const performCreateActor = async (args: {
  project: { id: number };
  source: IdentitySource;
  findsOnly: string | null;
  body: CreateActorBody;
  agentDbId: number | undefined;
  chatDbId: number | undefined;
  systemTags: SystemTags | undefined;
}): Promise<{ status: 200 | 201; actor: unknown }> => {
  const instructions = args.body.instructions ?? null;

  if (args.body.external_id !== undefined) {
    const result = await findOrCreateActor({
      projectId: args.project.id!,
      externalId: args.body.external_id,
      name: args.body.name,
      instructions,
      agentId: args.agentDbId,
      chatId: args.chatDbId,
      systemTags: args.systemTags,
      source: args.source,
      findsOnly: args.findsOnly,
    });
    return { status: result.created ? 201 : 200, actor: result.actor };
  }

  const actor = await createActor({
    projectId: args.project.id!,
    name: args.body.name,
    externalId: args.body.external_id,
    instructions,
    agentId: args.agentDbId,
    chatId: args.chatDbId,
    systemTags: args.systemTags,
    source: args.source,
  });

  return { status: 201 as const, actor };
};

const validateCreateActorBody = (body: CreateActorBody): string | null => {
  return validateActorExclusivity({
    agentId: body.agent_id,
    chatId: body.chat_id,
  });
};

actorsRouter.post('/actors', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as CreateActorBody;
  const validationError = validateCreateActorBody(body);
  if (validationError) {
    throw new DomainError('VALIDATION_FAILED', validationError);
  }
  const systemTags = await readBodySystemTags({
    ctx,
    action: 'actors:UpdateActorSystemTags',
  });

  const targetProjectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'actors:CreateActor',
    resourceType: 'actor',
  });
  const projectDbId = Number(targetProjectId);
  const resolved = await resolveActorLinkedIds({
    agentId: body.agent_id,
    chatId: body.chat_id,
    projectId: projectDbId,
  });

  const result = await performCreateActor({
    project: { id: projectDbId },
    source: callerSource(ctx),
    findsOnly: servedActor(ctx),
    body,
    agentDbId: resolved.agentId ?? undefined,
    chatDbId: resolved.chatId ?? undefined,
    systemTags,
  });

  ctx.status = result.status;
  ctx.body = result.actor;
});

actorsRouter.delete('/actors/:actor_id', async (ctx: Context) => {
  await authorizeActor({ ctx, action: 'actors:DeleteActor' });

  ctx.body = await deleteActor({
    named: actorAsNamed(ctx),
    activeSubscriptions: parseEnumQuery({
      ctx,
      name: 'active_subscriptions',
      allowed: ACTIVE_SUBSCRIPTIONS,
    }),
  });
});

type UpdateActorBody = {
  name?: string;
  external_id?: string;
  instructions?: string | null;
  agent_id?: string | null;
  chat_id?: string | null;
  owner_actor_id?: string | null;
  tags?: unknown;
};

actorsRouter.patch('/actors/:actor_id', async (ctx: Context) => {
  declareBodyTags(ctx);
  requireAuth(ctx);
  const body = ctx.request.body as UpdateActorBody;
  // Before the actor is authorized, so a served actor learns nothing of it.
  const owner =
    body.owner_actor_id === undefined
      ? undefined
      : ownerWrite({
          servedActor: servedActor(ctx),
          ownerId: body.owner_actor_id,
        });
  await authorizeActor({ ctx, action: 'actors:UpdateActor' });
  const systemTags = await readBodySystemTags({
    ctx,
    action: 'actors:UpdateActorSystemTags',
  });

  const updated = await updateActor({
    id: ctx.params.actor_id,
    name: body.name,
    externalId: body.external_id,
    instructions: body.instructions,
    agentId: body.agent_id,
    chatId: body.chat_id,
    owner,
    tags: readTagBag(body.tags),
    systemTags,
    source: callerSource(ctx),
  });

  ctx.body = updated;
});

actorsRouter.get('/actors/:actor_id/identities', async (ctx: Context) => {
  await authorizeActor({
    ctx,
    action: 'actors:ListActorIdentities',
  });
  ctx.body = await listActorIdentities({
    id: ctx.params.actor_id,
    ...parsePagination(ctx),
  });
});

actorsRouter.post('/actors/:actor_id/identities', async (ctx: Context) => {
  requireAuth(ctx);
  await authorizeActor({
    ctx,
    action: 'actors:LinkActorIdentity',
  });
  const { identity } = ctx.request.body as { identity: string };
  const linked = await linkActorIdentity({
    id: ctx.params.actor_id,
    identity,
    source: callerSource(ctx),
  });
  ctx.status = linked.created ? 201 : 200;
  ctx.body = linked.identity;
});

actorsRouter.delete(
  '/actors/:actor_id/identities/:identity',
  async (ctx: Context) => {
    await authorizeActor({
      ctx,
      action: 'actors:UnlinkActorIdentity',
    });
    const allowLast = ctx.query.allow_last === 'true';
    if (allowLast) {
      await authorizeActor({
        ctx,
        action: 'actors:UnlinkLastActorIdentity',
      });
    }
    await unlinkActorIdentity({
      id: ctx.params.actor_id,
      identity: ctx.params.identity,
      allowLast,
    });
    ctx.status = 204;
  }
);

export { actorsRouter };

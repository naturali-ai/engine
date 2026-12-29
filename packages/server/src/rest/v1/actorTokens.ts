import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError, notFound } from 'src/errors';
import {
  actorTokenInvalid,
  deleteActorToken,
  findActorTokenScope,
  findRefreshTokenOwner,
  listActorTokens,
  refreshActorToken,
} from 'src/lib/actorTokens';
import { recordAuthorizationDecision } from 'src/middleware/audit';

import { mintActorToken } from './actorTokenMint';
import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import {
  assertServedActorItem,
  namedListOwner,
  servedActor,
} from './servedActor';

const actorTokensRouter = new Router<Context>();

const queryString = (value: unknown): string | undefined => {
  return typeof value === 'string' && value ? value : undefined;
};

/**
 * @openapi
 * /api/v1/actor-tokens:
 *   get:
 *     $ref: 'openapi/v1/actor-tokens.yaml#/paths/~1api~1v1~1actor-tokens/get'
 */
actorTokensRouter.get('/actor-tokens', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds, actorId } = await resolveListScope({
    ctx,
    action: 'actors:ListActorTokens',
    resourceType: 'actor',
    projectSelector: 'optional',
    owner: namedListOwner({ ctx, actorId: queryString(ctx.query.actor_id) }),
  });
  ctx.body = await listActorTokens({
    projectIds,
    actorId,
    ...parsePagination(ctx),
  });
});

/**
 * On the explicit mint alone, never in `mintActorToken`: a sign-in proves the
 * person by its code, whatever request carries it.
 */
const assertServesNoActor = (ctx: Context): void => {
  if (servedActor(ctx) === null) return;
  recordAuthorizationDecision(ctx, {
    action: 'actors:CreateActorToken',
    allowed: false,
  });
  throw new DomainError(
    'CREDENTIAL_NARROWED',
    'A request serving an actor creates no actor token: the token would outlive the access the request was given.'
  );
};

/**
 * @openapi
 * /api/v1/actor-tokens:
 *   post:
 *     $ref: 'openapi/v1/actor-tokens.yaml#/paths/~1api~1v1~1actor-tokens/post'
 */
actorTokensRouter.post('/actor-tokens', async (ctx: Context) => {
  requireAuth(ctx);
  assertServesNoActor(ctx);
  const body = ctx.request.body as {
    actor_id?: unknown;
    audience?: unknown;
    policy_ids?: string[];
    actor_group_id?: string | null;
  };
  if (typeof body.actor_id !== 'string' || !body.actor_id) {
    throw new DomainError('VALIDATION_FAILED', 'actor_id is required.', {
      field: 'actor_id',
    });
  }
  ctx.status = 201;
  ctx.body = await mintActorToken({
    ctx,
    actorId: body.actor_id,
    audience: body.audience,
    policyIds: body.policy_ids,
    actorGroupId: body.actor_group_id ?? null,
    beforeIssue: null,
  });
});

// Registered before `/:actor_token_id`.
/**
 * @openapi
 * /api/v1/actor-tokens/refresh:
 *   post:
 *     $ref: 'openapi/v1/actor-tokens.yaml#/paths/~1api~1v1~1actor-tokens~1refresh/post'
 */
actorTokensRouter.post('/actor-tokens/refresh', async (ctx: Context) => {
  requireAuth(ctx);
  const { refresh_token: refreshToken } = ctx.request.body as {
    refresh_token?: unknown;
  };
  const owner = await findRefreshTokenOwner({ refreshToken });
  assertServedActorItem({
    ctx,
    actorId: owner.actorId,
    notFound: actorTokenInvalid,
  });
  await resolveWriteProjectId({
    ctx,
    projectPublicId: owner.projectPublicId,
    action: 'actors:RefreshActorToken',
    resourceType: 'actor',
    resourceId: owner.actorId,
  });
  ctx.body = await refreshActorToken({
    refreshToken: refreshToken as string,
  });
});

/**
 * @openapi
 * /api/v1/actor-tokens/{actor_token_id}:
 *   delete:
 *     $ref: 'openapi/v1/actor-tokens.yaml#/paths/~1api~1v1~1actor-tokens~1{actor_token_id}/delete'
 */
actorTokensRouter.delete(
  '/actor-tokens/:actor_token_id',
  async (ctx: Context) => {
    requireAuth(ctx);
    const id = ctx.params.actor_token_id;
    const scope = await findActorTokenScope({ id });
    const unknown = () => {
      return notFound({ noun: 'Actor token', id });
    };
    if (!scope) throw unknown();
    assertServedActorItem({ ctx, actorId: scope.actorId, notFound: unknown });
    await resolveWriteProjectId({
      ctx,
      projectPublicId: scope.projectPublicId,
      action: 'actors:DeleteActorToken',
      resourceType: 'actor',
      resourceId: scope.actorId,
    });
    await deleteActorToken({ id });
    ctx.status = 204;
  }
);

export { actorTokensRouter };

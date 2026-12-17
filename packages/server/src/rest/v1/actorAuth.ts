import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { findOrCreateActor } from 'src/lib/actorCreation';
import { linkEmailIdentity } from 'src/lib/actorLinkCodes';
import {
  checkActorSignInCode,
  sendActorSignInCode,
  spendActorSignInCode,
} from 'src/lib/actorSignInCodes';
import { principalFromAuthUser } from 'src/lib/principals';

import { mintActorToken } from './actorTokenMint';
import {
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { servedActor } from './servedActor';

const actorAuthRouter = new Router<Context>();

/** The tags of an actor a static code's first sign-in creates. */
const STATIC_CODE_ACTOR_TAGS = { test: 'true' };

/** A sign-in may create the actor, so its caller needs what creating one does. */
const requireActorCreation = (args: {
  ctx: Context;
  projectPublicId: string;
}) => {
  return resolveWriteProjectId({
    ...args,
    action: 'actors:CreateActor',
    resourceType: 'actor',
  });
};

/**
 * @openapi
 * /api/v1/actor-auth/code:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1code/post'
 */
actorAuthRouter.post('/actor-auth/code', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as { project_id?: string; email?: unknown };
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: body.project_id,
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'actor-auth:SendActorSignInCode',
    resourceType: 'actor_sign_in_code',
  });
  await sendActorSignInCode({
    projectId,
    projectPublicId,
    email: body.email,
    purpose: 'sign_in',
  });
  ctx.status = 204;
});

/**
 * @openapi
 * /api/v1/actor-auth/code/verify:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1code~1verify/post'
 */
actorAuthRouter.post('/actor-auth/code/verify', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    email?: unknown;
    code?: unknown;
    audience?: unknown;
    policy_ids?: string[];
  };
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: body.project_id,
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'actor-auth:VerifyActorSignInCode',
    resourceType: 'actor_sign_in_code',
  });
  await requireActorCreation({ ctx, projectPublicId });
  const checked = await checkActorSignInCode({
    projectId,
    email: body.email,
    code: body.code,
    purpose: 'sign_in',
  });
  const { actor, created } = await findOrCreateActor({
    projectId,
    externalId: `email:${checked.email}`,
    name: checked.email,
    ...(checked.staticCodeId === null ? {} : { tags: STATIC_CODE_ACTOR_TAGS }),
    source: { type: 'caller', principal: principalFromAuthUser(ctx.authUser) },
  });
  const token = await mintActorToken({
    ctx,
    actorId: actor.id,
    audience: body.audience,
    policyIds: body.policy_ids,
    beforeIssue: (transaction) => {
      return spendActorSignInCode({
        codeRowId: checked.codeRowId,
        staticCodeId: checked.staticCodeId,
        transaction,
      });
    },
  });
  ctx.status = 201;
  ctx.body = { ...token, created };
});

/** A link route acts for the actor the request serves: an actor token's or an On-Behalf-Of assertion's. */
const requireServedActor = (ctx: Context): string => {
  const actor = servedActor(ctx);
  if (actor === null) {
    throw new DomainError(
      'SERVED_ACTOR_REQUIRED',
      'Linking an address acts for an actor: call with its actor access token, or with a project credential and an On-Behalf-Of assertion naming it.'
    );
  }
  return actor;
};

/** The project of the served actor, once the caller may take `action` there. */
const resolveLinkProject = async (args: {
  ctx: Context;
  projectPublicId: string | undefined;
  action: string;
}) => {
  const projectPublicId = resolveWriteProjectPublicId({
    ctx: args.ctx,
    projectPublicId: args.projectPublicId,
  });
  const projectId = await resolveWriteProjectId({
    ctx: args.ctx,
    projectPublicId,
    action: args.action,
    resourceType: 'actor_sign_in_code',
  });
  return { projectId, projectPublicId };
};

/**
 * @openapi
 * /api/v1/actor-auth/link/code:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1link~1code/post'
 */
actorAuthRouter.post('/actor-auth/link/code', async (ctx: Context) => {
  requireAuth(ctx);
  requireServedActor(ctx);
  const body = ctx.request.body as { project_id?: string; email?: unknown };
  const { projectId, projectPublicId } = await resolveLinkProject({
    ctx,
    projectPublicId: body.project_id,
    action: 'actor-auth:SendActorLinkCode',
  });
  await sendActorSignInCode({
    projectId,
    projectPublicId,
    email: body.email,
    purpose: 'link',
  });
  ctx.status = 204;
});

/**
 * @openapi
 * /api/v1/actor-auth/link/verify:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1link~1verify/post'
 */
actorAuthRouter.post('/actor-auth/link/verify', async (ctx: Context) => {
  requireAuth(ctx);
  const actorPublicId = requireServedActor(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    email?: unknown;
    code?: unknown;
  };
  const { projectId } = await resolveLinkProject({
    ctx,
    projectPublicId: body.project_id,
    action: 'actor-auth:VerifyActorLinkCode',
  });
  const linked = await linkEmailIdentity({
    projectId,
    actorPublicId,
    email: body.email,
    code: body.code,
    source: { type: 'caller', principal: principalFromAuthUser(ctx.authUser) },
  });
  ctx.status = linked.created ? 201 : 200;
  ctx.body = linked.identity;
});

export { actorAuthRouter };

import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { findOrCreateActor } from 'src/lib/actorCreation';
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
  await sendActorSignInCode({ projectId, projectPublicId, email: body.email });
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

export { actorAuthRouter };

import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { linkEmailIdentity } from 'src/lib/actorLinkCodes';
import {
  actorForSignInCode,
  redeemActorSignInCode,
} from 'src/lib/actorSignInActor';
import {
  sendActorSignInCode,
  spendActorSignInCode,
} from 'src/lib/actorSignInCodes';
import { issueChannelLinkCode } from 'src/lib/channelLinks';
import { principalFromAuthUser } from 'src/lib/principals';

import { mintActorToken } from './actorTokenMint';
import {
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { servedActor } from './servedActor';

const actorAuthRouter = new Router<Context>();

/**
 * A sign-in creates the actor unless `create_actor` is `false`; one that may
 * create needs what creating one does.
 */
const requireActorCreation = async (args: {
  ctx: Context;
  projectPublicId: string;
  createActor: boolean;
}) => {
  if (!args.createActor) return;
  await resolveWriteProjectId({
    ctx: args.ctx,
    projectPublicId: args.projectPublicId,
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
  const body = ctx.request.body as {
    project_id?: string;
    email?: unknown;
    create_actor?: boolean;
  };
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
    requireActor: body.create_actor === false,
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
    create_actor?: boolean;
  };
  const createActor = body.create_actor !== false;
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
  await requireActorCreation({ ctx, projectPublicId, createActor });
  const { checked, actorId, created } = await actorForSignInCode({
    projectId,
    email: body.email,
    code: body.code,
    createActor,
    source: { type: 'caller', principal: principalFromAuthUser(ctx.authUser) },
  });
  const token = await mintActorToken({
    ctx,
    actorId,
    audience: body.audience,
    policyIds: body.policy_ids,
    actorGroupId: null,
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

/**
 * @openapi
 * /api/v1/actor-auth/code/redeem:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1code~1redeem/post'
 */
actorAuthRouter.post('/actor-auth/code/redeem', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    email?: unknown;
    code?: unknown;
    create_actor?: boolean;
  };
  const createActor = body.create_actor !== false;
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: body.project_id,
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'actor-auth:RedeemActorSignInCode',
    resourceType: 'actor_sign_in_code',
  });
  await requireActorCreation({ ctx, projectPublicId, createActor });
  ctx.body = await redeemActorSignInCode({
    projectId,
    email: body.email,
    code: body.code,
    createActor,
    source: { type: 'caller', principal: principalFromAuthUser(ctx.authUser) },
  });
});

/** A link route acts for the actor the request serves: an actor token's, an On-Behalf-Of assertion's or the `Actor-Id` header's. */
const requireServedActor = (ctx: Context): string => {
  const actor = servedActor(ctx);
  if (actor === null) {
    throw new DomainError(
      'SERVED_ACTOR_REQUIRED',
      'Linking an address acts for an actor: call with its actor access token, or with a project credential naming it in the Actor-Id header or an On-Behalf-Of assertion.'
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
    requireActor: false,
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

/**
 * @openapi
 * /api/v1/actor-auth/link/channel-code:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1link~1channel-code/post'
 */
actorAuthRouter.post('/actor-auth/link/channel-code', async (ctx: Context) => {
  requireAuth(ctx);
  const actorPublicId = requireServedActor(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    channel_id: string;
    language?: string | null;
    bring_cases?: boolean;
  };
  const { projectId } = await resolveLinkProject({
    ctx,
    projectPublicId: body.project_id,
    action: 'actor-auth:CreateActorChannelLinkCode',
  });
  ctx.status = 201;
  ctx.body = await issueChannelLinkCode({
    projectId,
    actorPublicId,
    channelPublicId: body.channel_id,
    language: body.language ?? null,
    bringCases: body.bring_cases ?? true,
  });
});

export { actorAuthRouter };

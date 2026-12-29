import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import {
  actorAuthStaticCodes,
  createStaticCode,
  deleteStaticCode,
  getStaticCode,
  listStaticCodes,
  updateStaticCode,
} from 'src/lib/actorAuthStaticCodes';
import { readsShowing } from 'src/lib/permissionCatalog';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { makeItemRouteAuthorizer } from './resourceAccess';

const staticCodeAccess = makeItemRouteAuthorizer({
  findScope: actorAuthStaticCodes.findScope,
  resourceType: 'actor_auth_static_code',
  shownBy: readsShowing({ module: 'actor-auth', noun: 'StaticCode' }),
  param: 'static_code_id',
  label: 'Static code',
  owner: 'nobody',
});

const actorAuthStaticCodesRouter = new Router<Context>();

/**
 * @openapi
 * /api/v1/actor-auth/static-codes:
 *   get:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1static-codes/get'
 */
actorAuthStaticCodesRouter.get(
  '/actor-auth/static-codes',
  async (ctx: Context) => {
    requireAuth(ctx);
    const { projectIds } = await resolveListScope({
      ctx,
      action: 'actor-auth:ListStaticCodes',
      resourceType: 'actor_auth_static_code',
      projectSelector: 'optional',
      owner: 'nobody',
    });
    ctx.body = await listStaticCodes({ projectIds, ...parsePagination(ctx) });
  }
);

/**
 * @openapi
 * /api/v1/actor-auth/static-codes:
 *   post:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1static-codes/post'
 */
actorAuthStaticCodesRouter.post(
  '/actor-auth/static-codes',
  async (ctx: Context) => {
    requireAuth(ctx);
    const body = ctx.request.body as {
      project_id?: string;
      email?: unknown;
      code?: unknown;
      expires_at?: unknown;
    };
    const projectId = await resolveWriteProjectId({
      ctx,
      projectPublicId: body.project_id,
      action: 'actor-auth:CreateStaticCode',
      resourceType: 'actor_auth_static_code',
    });
    ctx.status = 201;
    ctx.body = await createStaticCode({
      projectId: Number(projectId),
      email: body.email,
      code: body.code,
      expiresAt: body.expires_at,
    });
  }
);

/**
 * @openapi
 * /api/v1/actor-auth/static-codes/{static_code_id}:
 *   get:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1static-codes~1{static_code_id}/get'
 */
actorAuthStaticCodesRouter.get(
  '/actor-auth/static-codes/:static_code_id',
  async (ctx: Context) => {
    await staticCodeAccess.authorize({
      ctx,
      action: 'actor-auth:GetStaticCode',
      onDenied: 'refuse',
    });
    ctx.body = await getStaticCode({ id: ctx.params.static_code_id });
  }
);

/**
 * @openapi
 * /api/v1/actor-auth/static-codes/{static_code_id}:
 *   patch:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1static-codes~1{static_code_id}/patch'
 */
actorAuthStaticCodesRouter.patch(
  '/actor-auth/static-codes/:static_code_id',
  async (ctx: Context) => {
    await staticCodeAccess.authorizeWrite({
      ctx,
      action: 'actor-auth:UpdateStaticCode',
    });
    const body = ctx.request.body as {
      email?: unknown;
      code?: unknown;
      expires_at?: unknown;
    };
    ctx.body = await updateStaticCode({
      id: ctx.params.static_code_id,
      fields: body,
    });
  }
);

/**
 * @openapi
 * /api/v1/actor-auth/static-codes/{static_code_id}:
 *   delete:
 *     $ref: 'openapi/v1/actor-auth.yaml#/paths/~1api~1v1~1actor-auth~1static-codes~1{static_code_id}/delete'
 */
actorAuthStaticCodesRouter.delete(
  '/actor-auth/static-codes/:static_code_id',
  async (ctx: Context) => {
    await staticCodeAccess.authorizeWrite({
      ctx,
      action: 'actor-auth:DeleteStaticCode',
    });
    await deleteStaticCode({
      id: ctx.params.static_code_id,
      missing: 'refuse',
    });
    ctx.status = 204;
  }
);

export { actorAuthStaticCodesRouter };

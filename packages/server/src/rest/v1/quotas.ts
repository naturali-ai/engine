import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError, notFound } from 'src/errors';
import {
  createOrganizationQuota,
  isOrganizationQuota,
} from 'src/lib/organizationQuotas';
import { readsShowing } from 'src/lib/permissionCatalog';
import {
  createQuota,
  deleteQuota,
  getQuota,
  listQuotas,
  quotas,
  updateQuota,
} from 'src/lib/quotas';
import { QUOTA_SCOPES } from 'src/lib/quotaShape';
import { setUnitHoldings } from 'src/lib/quotaUnitHoldings';
import { releaseUnits } from 'src/lib/quotaUnitRelease';
import { readUnitAllowance, reportUnits } from 'src/lib/quotaUnits';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import {
  parseEnumQuery,
  parsePagination,
  parseStringQuery,
  requireAdmin,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { idempotencyKeyOf, statedHoldings, unitKeyOf } from './idempotencyKey';
import { resolveListScope } from './listScope';
import { makeItemRouteAuthorizer } from './resourceAccess';
import { outsideServedActor } from './servedActor';

const quotasRouter = new Router<Context>();

/**
 * Every `/quotas/:quota_id` route authorizes against the quota's own SRN rather than the
 * project wildcard a statement naming one quota can never match.
 */
const quotaAccess = makeItemRouteAuthorizer({
  findScope: quotas.findScope,
  resourceType: 'quota',
  shownBy: readsShowing({ module: 'quotas', noun: 'Quota' }),
  param: 'quota_id',
  label: 'Quota',
  owner: 'nobody',
});

const ORGANIZATION_QUOTA = "on an organization's quota";

/**
 * An organization's quota is reached by an unrestricted credential only: a
 * write by any other is `403`, a read `404`. `undefined` when `quota_id` names
 * no organization's quota, which leaves the project route's own authorization.
 */
const authorizeOrganizationQuota = async (args: {
  ctx: Context;
  action: string;
  access: 'read' | 'write';
}): Promise<{ projectIds: undefined } | undefined> => {
  const id: string = args.ctx.params.quota_id;
  if (!(await isOrganizationQuota({ id }))) return undefined;
  requireAuth(args.ctx);
  if (args.access === 'read' && !args.ctx.authUser.unrestricted) {
    throw notFound({ noun: 'Quota', id });
  }
  await requireAdmin(args.ctx, args.action, null, ORGANIZATION_QUOTA);
  return { projectIds: undefined };
};

type QuotaAnswer = Awaited<ReturnType<typeof getQuota>>;

/**
 * A quota as its route answers it. `current_usage` is what people spent, so a
 * request serving an actor reads it on that actor's own quota only.
 */
const answerQuota = (args: { ctx: Context; quota: QuotaAnswer }): void => {
  const { ctx, quota } = args;
  const hidden = outsideServedActor({
    ctx,
    actorId: quota.scope === 'actor' ? quota.scope_ref : null,
  });
  ctx.body = hidden ? { ...quota, current_usage: null } : quota;
};

const parseStringOrUndefined = (v: unknown): string | undefined => {
  return typeof v === 'string' ? v : undefined;
};

const parseNullableString = (v: unknown): string | null | undefined => {
  if (v === null) return null;
  if (typeof v === 'string') return v;
  return undefined;
};

/**
 * @openapi
 * /api/v1/quotas:
 *   post:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas/post'
 */
quotasRouter.post('/quotas', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as Record<string, unknown>;

  if (body.scope === 'organization') {
    await requireAdmin(ctx, 'quotas:CreateQuota', null, ORGANIZATION_QUOTA);
    if (body.project_id !== undefined) {
      throw new DomainError(
        'VALIDATION_FAILED',
        'scope "organization" takes no project_id: scope_ref names the organization.'
      );
    }
    ctx.status = 201;
    const quota = await createOrganizationQuota({
      organizationPublicId: body.scope_ref,
      metric: body.metric as string,
      window: body.window as string,
      limit: body.limit,
      mode: parseStringOrUndefined(body.mode),
      onUnpriced: parseStringOrUndefined(body.on_unpriced),
      perKey: body.per_key,
      countSearches: body.count_searches,
      providerSystemTags: body.provider_system_tags,
      excludeProviderSystemTags: body.exclude_provider_system_tags,
    });
    answerQuota({ ctx, quota });
    return;
  }

  const targetProjectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: parseStringOrUndefined(body.project_id),
    action: 'quotas:CreateQuota',
    resourceType: 'quota',
  });
  const quota = await createQuota({
    projectId: Number(targetProjectId),
    scope: body.scope as string,
    scopeRef: parseNullableString(body.scope_ref),
    metric: body.metric as string,
    window: body.window as string,
    limit: body.limit,
    mode: parseStringOrUndefined(body.mode),
    onUnpriced: parseStringOrUndefined(body.on_unpriced),
    meterType: parseStringOrUndefined(body.meter_type),
    unit: parseNullableString(body.unit),
    perKey: body.per_key,
    countSearches: body.count_searches,
    providerSystemTags: body.provider_system_tags,
    excludeProviderSystemTags: body.exclude_provider_system_tags,
  });

  ctx.status = 201;
  answerQuota({ ctx, quota });
});

/**
 * @openapi
 * /api/v1/quotas:
 *   get:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas/get'
 */
quotasRouter.get('/quotas', async (ctx: Context) => {
  requireAuth(ctx);

  const { projectIds } = await resolveListScope({
    ctx,
    action: 'quotas:ListQuotas',
    resourceType: 'quota',
    projectSelector: 'optional',
    owner: 'nobody',
  });

  ctx.body = await listQuotas({
    projectIds,
    scope: parseEnumQuery({ ctx, name: 'scope', allowed: QUOTA_SCOPES }),
    scopeRef: parseStringQuery({ ctx, name: 'scope_ref' }),
    ...parsePagination(ctx),
  });
});

/** The project whose units a request may act on, and what else it names. */
const authorizeUnits = async (args: {
  ctx: Context;
  action: string;
  named: Record<string, unknown>;
}) => {
  const { ctx, action, named } = args;
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: parseStringOrUndefined(named.project_id),
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action,
    resourceType: 'quota',
  });
  return {
    projectId: Number(projectId),
    projectPublicId,
    unit: named.unit as string,
    actorId: parseStringOrUndefined(named.actor_id),
    actorGroupId: parseStringOrUndefined(named.actor_group_id),
  };
};

/**
 * @openapi
 * /api/v1/quotas/units:
 *   post:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1units/post'
 */
quotasRouter.post('/quotas/units', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as Record<string, unknown>;
  const units = await authorizeUnits({
    ctx,
    action: 'quotas:ReportQuotaUnits',
    named: body,
  });
  const { report, created } = await reportUnits({
    ...units,
    key: unitKeyOf(body.key),
    quantity: body.quantity === undefined ? 1 : (body.quantity as number),
    idempotencyKey: idempotencyKeyOf(ctx),
  });
  ctx.status = created ? 201 : 200;
  ctx.body = report;
});

/**
 * @openapi
 * /api/v1/quotas/units:
 *   get:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1units/get'
 */
quotasRouter.get('/quotas/units', async (ctx: Context) => {
  requireAuth(ctx);
  const { query } = ctx;
  const units = await authorizeUnits({
    ctx,
    action: 'quotas:GetQuotaUnits',
    named: query,
  });
  ctx.body = await readUnitAllowance({
    ...units,
    key: unitKeyOf(query.key),
    quantity: query.quantity === undefined ? 1 : Number(query.quantity),
  });
});

/**
 * @openapi
 * /api/v1/quotas/units/release:
 *   post:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1units~1release/post'
 */
quotasRouter.post('/quotas/units/release', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as Record<string, unknown>;
  const { projectId, projectPublicId } = await authorizeUnits({
    ctx,
    action: 'quotas:ReleaseQuotaUnits',
    named: body,
  });
  ctx.body = await releaseUnits({
    projectId,
    projectPublicId,
    unit: body.unit as string | undefined,
    key: unitKeyOf(body.key),
    idempotencyKey: idempotencyKeyOf(ctx),
  });
});

/**
 * @openapi
 * /api/v1/quotas/units/holdings:
 *   put:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1units~1holdings/put'
 */
quotasRouter.put('/quotas/units/holdings', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as Record<string, unknown>;
  const units = await authorizeUnits({
    ctx,
    action: 'quotas:SetQuotaUnitHoldings',
    named: body,
  });
  ctx.body = await setUnitHoldings({ ...units, ...statedHoldings(body) });
});

/**
 * @openapi
 * /api/v1/quotas/{quota_id}:
 *   get:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1{quota_id}/get'
 */
quotasRouter.get('/quotas/:quota_id', async (ctx: Context) => {
  const { projectIds } =
    (await authorizeOrganizationQuota({
      ctx,
      action: 'quotas:GetQuota',
      access: 'read',
    })) ??
    (await quotaAccess.authorizeRead({ ctx, action: 'quotas:GetQuota' }));
  const quota = await getQuota({ projectIds, id: ctx.params.quota_id });
  answerQuota({ ctx, quota });
});

/**
 * @openapi
 * /api/v1/quotas/{quota_id}:
 *   patch:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1{quota_id}/patch'
 */
quotasRouter.patch('/quotas/:quota_id', async (ctx: Context) => {
  const { projectIds } =
    (await authorizeOrganizationQuota({
      ctx,
      action: 'quotas:UpdateQuota',
      access: 'write',
    })) ??
    (await quotaAccess.authorizeWrite({ ctx, action: 'quotas:UpdateQuota' }));
  const body = ctx.request.body as Record<string, unknown>;

  const quota = await updateQuota({
    projectIds,
    id: ctx.params.quota_id,
    limit: body.limit,
    mode: parseStringOrUndefined(body.mode),
    onUnpriced: parseStringOrUndefined(body.on_unpriced),
    countSearches: body.count_searches,
  });
  answerQuota({ ctx, quota });
});

/**
 * @openapi
 * /api/v1/quotas/{quota_id}:
 *   delete:
 *     $ref: 'openapi/v1/quotas.yaml#/paths/~1api~1v1~1quotas~1{quota_id}/delete'
 */
quotasRouter.delete('/quotas/:quota_id', async (ctx: Context) => {
  const { projectIds } =
    (await authorizeOrganizationQuota({
      ctx,
      action: 'quotas:DeleteQuota',
      access: 'write',
    })) ??
    (await quotaAccess.authorizeWrite({ ctx, action: 'quotas:DeleteQuota' }));
  // The success response is `204 No Content`, so the audit middleware has no
  // body to backfill the project/SRN from — hand it the resolved resource
  // before the delete runs (see `setAuditResourceHint`).
  const quota = await getQuota({ projectIds, id: ctx.params.quota_id });
  if (quota.project_id !== null) {
    setAuditResourceHint(ctx, {
      projectPublicId: quota.project_id,
      resourceSrn: projectSrn({
        projectId: quota.project_id,
        type: 'quota',
        id: quota.id,
      }),
      resourcePublicId: quota.id,
    });
  }

  await deleteQuota({ projectIds, id: ctx.params.quota_id });

  ctx.status = 204;
});

export { quotasRouter };

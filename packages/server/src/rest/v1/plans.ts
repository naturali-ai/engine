import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { readsShowing } from 'src/lib/permissionCatalog';
import {
  createPlan,
  deletePlan,
  getPlan,
  listPlans,
  plans,
  updatePlan,
} from 'src/lib/plans';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { makeItemRouteAuthorizer } from './resourceAccess';

const plansRouter = new Router<Context>();

const planAccess = makeItemRouteAuthorizer({
  findScope: plans.findScope,
  resourceType: 'plan',
  shownBy: readsShowing({ module: 'plans', noun: 'Plan' }),
  param: 'plan_id',
  label: 'Plan',
  owner: 'nobody',
});

type PlanBody = {
  project_id?: string;
  name?: unknown;
  grace_period_seconds?: unknown;
  states?: unknown;
};

plansRouter.get('/plans', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'plans:ListPlans',
    resourceType: 'plan',
    projectSelector: 'optional',
    owner: 'nobody',
  });
  ctx.body = await listPlans({ projectIds, ...parsePagination(ctx) });
});

plansRouter.post('/plans', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as PlanBody;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'plans:CreatePlan',
    resourceType: 'plan',
  });
  ctx.status = 201;
  ctx.body = await createPlan({
    projectId: Number(projectId),
    name: body.name,
    gracePeriodSeconds: body.grace_period_seconds,
    states: body.states,
    writer: ctx.authUser,
  });
});

plansRouter.get('/plans/:plan_id', async (ctx: Context) => {
  const { projectIds } = await planAccess.authorizeRead({
    ctx,
    action: 'plans:GetPlan',
  });
  ctx.body = await getPlan({ projectIds, id: ctx.params.plan_id });
});

plansRouter.patch('/plans/:plan_id', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await planAccess.authorizeWrite({
    ctx,
    action: 'plans:UpdatePlan',
  });
  const body = ctx.request.body as PlanBody;
  ctx.body = await updatePlan({
    projectIds,
    id: ctx.params.plan_id,
    name: body.name,
    gracePeriodSeconds: body.grace_period_seconds,
    states: body.states,
    writer: ctx.authUser,
  });
});

plansRouter.delete('/plans/:plan_id', async (ctx: Context) => {
  const { projectIds } = await planAccess.authorizeWrite({
    ctx,
    action: 'plans:DeletePlan',
  });
  const id: string = ctx.params.plan_id;
  // `204 No Content` leaves the audit middleware no body to backfill from.
  const plan = await getPlan({ projectIds, id });
  setAuditResourceHint(ctx, {
    projectPublicId: plan.project_id,
    resourceSrn: projectSrn({ projectId: plan.project_id, type: 'plan', id }),
    resourcePublicId: id,
  });
  await deletePlan({ projectIds, id });
  ctx.status = 204;
});

export { plansRouter };

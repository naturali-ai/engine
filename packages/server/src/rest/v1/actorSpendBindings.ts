import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import {
  actorSpendBindings,
  createActorSpendBinding,
  deleteActorSpendBinding,
  getActorSpendBinding,
  listActorSpendBindings,
  updateActorSpendBinding,
} from 'src/lib/actorSpendBindings';
import { readsShowing } from 'src/lib/permissionCatalog';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { makeItemRouteAuthorizer } from './resourceAccess';

const actorSpendBindingsRouter = new Router<Context>();

const bindingAccess = makeItemRouteAuthorizer({
  findScope: actorSpendBindings.findScope,
  resourceType: 'actor_spend_binding',
  shownBy: readsShowing({
    module: 'actor-spend-bindings',
    noun: 'ActorSpendBinding',
  }),
  param: 'actor_spend_binding_id',
  label: 'Actor spend binding',
});

type ActorSpendBindingBody = {
  project_id?: string;
  payer?: { ledger_id?: unknown };
  to?: unknown;
  units_per_usd?: unknown;
  refuse_at?: unknown;
  description?: string | null;
};

const readString = (value: unknown, field: string): string => {
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_FAILED', `${field} must be a string.`, {
      field,
    });
  }
  return value;
};

actorSpendBindingsRouter.get('/actor-spend-bindings', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'actor-spend-bindings:ListActorSpendBindings',
    resourceType: 'actor_spend_binding',
    projectSelector: 'optional',
  });
  ctx.body = await listActorSpendBindings({
    projectIds,
    ...parsePagination(ctx),
  });
});

actorSpendBindingsRouter.post('/actor-spend-bindings', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as ActorSpendBindingBody;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'actor-spend-bindings:CreateActorSpendBinding',
    resourceType: 'actor_spend_binding',
  });
  ctx.status = 201;
  ctx.body = await createActorSpendBinding({
    projectId: Number(projectId),
    ledgerId: readString(body.payer?.ledger_id, 'payer.ledger_id'),
    to: readString(body.to, 'to'),
    unitsPerUsd: body.units_per_usd,
    refuseAt: body.refuse_at,
    description: body.description,
  });
});

actorSpendBindingsRouter.get(
  '/actor-spend-bindings/:actor_spend_binding_id',
  async (ctx: Context) => {
    const { projectIds } = await bindingAccess.authorizeRead({
      ctx,
      action: 'actor-spend-bindings:GetActorSpendBinding',
    });
    ctx.body = await getActorSpendBinding({
      projectIds,
      id: ctx.params.actor_spend_binding_id,
    });
  }
);

actorSpendBindingsRouter.patch(
  '/actor-spend-bindings/:actor_spend_binding_id',
  async (ctx: Context) => {
    const { projectIds } = await bindingAccess.authorizeWrite({
      ctx,
      action: 'actor-spend-bindings:UpdateActorSpendBinding',
    });
    const body = ctx.request.body as ActorSpendBindingBody;
    ctx.body = await updateActorSpendBinding({
      projectIds,
      id: ctx.params.actor_spend_binding_id,
      to: body.to === undefined ? undefined : readString(body.to, 'to'),
      unitsPerUsd: body.units_per_usd,
      refuseAt: body.refuse_at,
      description: body.description,
    });
  }
);

actorSpendBindingsRouter.delete(
  '/actor-spend-bindings/:actor_spend_binding_id',
  async (ctx: Context) => {
    const { projectIds } = await bindingAccess.authorizeWrite({
      ctx,
      action: 'actor-spend-bindings:DeleteActorSpendBinding',
    });
    const binding = await getActorSpendBinding({
      projectIds,
      id: ctx.params.actor_spend_binding_id,
    });
    // `204 No Content` leaves the audit middleware no body to backfill from.
    setAuditResourceHint(ctx, {
      projectPublicId: binding.project_id,
      resourceSrn: projectSrn({
        projectId: binding.project_id,
        type: 'actor_spend_binding',
        id: binding.id,
      }),
      resourcePublicId: binding.id,
    });
    await deleteActorSpendBinding({
      projectIds,
      id: ctx.params.actor_spend_binding_id,
    });
    ctx.status = 204;
  }
);

export { actorSpendBindingsRouter };

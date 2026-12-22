import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { parseMetadataBag } from 'src/lib/metadataBag';
import {
  chargeSpendBinding,
  checkSpendBinding,
} from 'src/lib/spendBindingOperatorCharges';
import {
  createSpendBinding,
  deleteSpendBinding,
  getSpendBinding,
  listSpendBindings,
  type SpendBindingCharges,
  updateSpendBinding,
} from 'src/lib/spendBindings';

import { parsePagination, requireAdmin } from './helpers';

/**
 * Spend bindings are the operator's: every route takes an unrestricted
 * credential, since a binding charges an organization no project owns.
 */
const spendBindingsRouter = new Router<Context>();

type SpendBindingBody = {
  payer?: { ledger_id?: unknown; key?: unknown };
  pays_for?: { type?: unknown; id?: unknown };
  to?: unknown;
  charges?: SpendBindingCharges;
  refuse_at?: unknown;
  low_balance?: unknown;
  monthly_limit?: unknown;
  monthly_limit_mode?: unknown;
  description?: string | null;
};

type SpendBindingChargeBody = {
  amount?: unknown;
  external_ref?: unknown;
  description?: unknown;
  metadata?: unknown;
};

const readString = (value: unknown, field: string): string => {
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_FAILED', `${field} must be a string.`, {
      field,
    });
  }
  return value;
};

const optionalString = (value: unknown, field: string): string | undefined => {
  return value === undefined ? undefined : readString(value, field);
};

spendBindingsRouter.get('/spend-bindings', async (ctx: Context) => {
  await requireAdmin(ctx, 'spend-bindings:ListSpendBindings', null);
  ctx.body = await listSpendBindings({
    organizationPublicId: optionalString(
      ctx.query.organization_id,
      'organization_id'
    ),
    ...parsePagination(ctx),
  });
});

spendBindingsRouter.post('/spend-bindings', async (ctx: Context) => {
  await requireAdmin(ctx, 'spend-bindings:CreateSpendBinding', null);
  const body = ctx.request.body as SpendBindingBody;
  ctx.status = 201;
  ctx.body = await createSpendBinding({
    payer: {
      ledgerId: readString(body.payer?.ledger_id, 'payer.ledger_id'),
      key: readString(body.payer?.key, 'payer.key'),
    },
    paysFor: {
      type: readString(body.pays_for?.type, 'pays_for.type'),
      id: readString(body.pays_for?.id, 'pays_for.id'),
    },
    to: readString(body.to, 'to'),
    charges: body.charges,
    refuseAt: body.refuse_at,
    lowBalance: body.low_balance,
    monthlyLimit: body.monthly_limit,
    monthlyLimitMode: body.monthly_limit_mode,
    description: body.description,
  });
});

spendBindingsRouter.get(
  '/spend-bindings/:spend_binding_id',
  async (ctx: Context) => {
    await requireAdmin(ctx, 'spend-bindings:GetSpendBinding', null);
    ctx.body = await getSpendBinding({ id: ctx.params.spend_binding_id });
  }
);

spendBindingsRouter.patch(
  '/spend-bindings/:spend_binding_id',
  async (ctx: Context) => {
    await requireAdmin(ctx, 'spend-bindings:UpdateSpendBinding', null);
    const body = ctx.request.body as SpendBindingBody;
    ctx.body = await updateSpendBinding({
      id: ctx.params.spend_binding_id,
      to: optionalString(body.to, 'to'),
      charges: body.charges,
      refuseAt: body.refuse_at,
      lowBalance: body.low_balance,
      monthlyLimit: body.monthly_limit,
      monthlyLimitMode: body.monthly_limit_mode,
      description: body.description,
    });
  }
);

spendBindingsRouter.delete(
  '/spend-bindings/:spend_binding_id',
  async (ctx: Context) => {
    await requireAdmin(ctx, 'spend-bindings:DeleteSpendBinding', null);
    await deleteSpendBinding({ id: ctx.params.spend_binding_id });
    ctx.status = 204;
  }
);

spendBindingsRouter.post(
  '/spend-bindings/:spend_binding_id/charges',
  async (ctx: Context) => {
    await requireAdmin(ctx, 'spend-bindings:ChargeSpendBinding', null);
    const body = ctx.request.body as SpendBindingChargeBody;
    const { created, charge } = await chargeSpendBinding({
      id: ctx.params.spend_binding_id,
      amount: body.amount,
      externalRef: readString(body.external_ref, 'external_ref'),
      description: optionalString(body.description, 'description'),
      metadata: parseMetadataBag(body.metadata),
    });
    ctx.status = created ? 201 : 200;
    ctx.body = charge;
  }
);

spendBindingsRouter.post(
  '/spend-bindings/:spend_binding_id/check',
  async (ctx: Context) => {
    await requireAdmin(ctx, 'spend-bindings:CheckSpendBinding', null);
    await checkSpendBinding({ id: ctx.params.spend_binding_id });
    ctx.status = 204;
  }
);

export { spendBindingsRouter };

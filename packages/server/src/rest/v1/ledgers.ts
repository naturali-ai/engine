import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import {
  getLedgerAccount,
  listLedgerAccounts,
  putLedgerAccount,
} from 'src/lib/ledgerAccounts';
import {
  getLedgerAccountStatement,
  listLedgerAccountEntries,
} from 'src/lib/ledgerEntries';
import {
  createLedger,
  deleteLedger,
  getLedger,
  listLedgers,
  updateLedger,
} from 'src/lib/ledgers';
import { readNullableMetadataBag } from 'src/lib/metadataBag';
import { projectSrn } from 'src/lib/srnNames';
import { readStructuredQuery } from 'src/lib/structuredFilter';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { requireLedger } from './ledgerAccess';
import { resolveListScope } from './listScope';

const ledgersRouter = new Router<Context>();

type LedgerBody = {
  project_id?: string;
  name: string;
  unit: string;
  scale: number;
  description?: string | null;
  metadata?: unknown;
};

type AccountBody = {
  min_balance?: unknown;
  status?: unknown;
  metadata?: unknown;
};

const oneQueryValue = (ctx: Context, name: string): string | undefined => {
  const value = ctx.query[name];
  if (Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', `${name} must be one value.`, {
      field: name,
    });
  }
  return value;
};

ledgersRouter.get('/ledgers', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'ledgers:ListLedgers',
    resourceType: 'ledger',
    projectSelector: 'optional',
  });
  ctx.body = await listLedgers({ projectIds, ...parsePagination(ctx) });
});

ledgersRouter.post('/ledgers', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as LedgerBody;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'ledgers:CreateLedger',
    resourceType: 'ledger',
  });
  ctx.status = 201;
  ctx.body = await createLedger({
    projectId: Number(projectId),
    name: body.name,
    unit: body.unit,
    scale: body.scale,
    description: body.description,
    metadata: readNullableMetadataBag(body.metadata),
  });
});

ledgersRouter.get('/ledgers/:ledger_id', async (ctx: Context) => {
  const { projectIds } = await requireLedger({
    ctx,
    action: 'ledgers:GetLedger',
    access: 'read',
    targets: [{ type: 'ledger' }],
  });
  ctx.body = await getLedger({ id: ctx.params.ledger_id, projectIds });
});

ledgersRouter.patch('/ledgers/:ledger_id', async (ctx: Context) => {
  const { projectIds } = await requireLedger({
    ctx,
    action: 'ledgers:UpdateLedger',
    access: 'write',
    targets: [{ type: 'ledger' }],
  });
  const body = ctx.request.body as LedgerBody;
  ctx.body = await updateLedger({
    id: ctx.params.ledger_id,
    projectIds,
    name: body.name,
    description: body.description,
    metadata: readNullableMetadataBag(body.metadata),
  });
});

ledgersRouter.delete('/ledgers/:ledger_id', async (ctx: Context) => {
  const { projectIds, projectPublicId } = await requireLedger({
    ctx,
    action: 'ledgers:DeleteLedger',
    access: 'write',
    targets: [{ type: 'ledger' }],
  });
  const id: string = ctx.params.ledger_id;
  // A `204` has no body for the audit middleware to read the SRN from.
  setAuditResourceHint(ctx, {
    projectPublicId,
    resourceSrn: projectSrn({ projectId: projectPublicId, type: 'ledger', id }),
    resourcePublicId: id,
  });
  await deleteLedger({ id, projectIds });
  ctx.status = 204;
});

ledgersRouter.get('/ledgers/:ledger_id/accounts', async (ctx: Context) => {
  const { ledger } = await requireLedger({
    ctx,
    action: 'ledgers:ListLedgerAccounts',
    access: 'read',
    targets: [{ type: 'ledger_account' }],
  });
  ctx.body = await listLedgerAccounts({ ledger, ...parsePagination(ctx) });
});

ledgersRouter.put('/ledgers/:ledger_id/accounts/:key', async (ctx: Context) => {
  const key: string = ctx.params.key;
  const { ledger } = await requireLedger({
    ctx,
    action: 'ledgers:PutLedgerAccount',
    access: 'write',
    targets: [{ type: 'ledger_account', key }],
  });
  const body = ctx.request.body as AccountBody;
  const { account, created } = await putLedgerAccount({
    ledger,
    key,
    minBalance: body.min_balance,
    status: body.status,
    metadata: readNullableMetadataBag(body.metadata),
  });
  ctx.status = created ? 201 : 200;
  ctx.body = account;
});

ledgersRouter.get('/ledgers/:ledger_id/accounts/:key', async (ctx: Context) => {
  const key: string = ctx.params.key;
  const { ledger } = await requireLedger({
    ctx,
    action: 'ledgers:GetLedgerAccount',
    access: 'read',
    targets: [{ type: 'ledger_account', key }],
  });
  ctx.body = await getLedgerAccount({ ledger, key });
});

ledgersRouter.get(
  '/ledgers/:ledger_id/accounts/:key/entries',
  async (ctx: Context) => {
    const key: string = ctx.params.key;
    const { ledger } = await requireLedger({
      ctx,
      action: 'ledgers:GetLedgerAccountEntries',
      access: 'read',
      targets: [{ type: 'ledger_account', key }],
    });
    ctx.body = await listLedgerAccountEntries({
      ledger,
      key,
      metadata: readStructuredQuery({ name: 'metadata', query: ctx.query }),
      ...parsePagination(ctx),
    });
  }
);

ledgersRouter.get(
  '/ledgers/:ledger_id/accounts/:key/statement',
  async (ctx: Context) => {
    const key: string = ctx.params.key;
    const { ledger } = await requireLedger({
      ctx,
      action: 'ledgers:GetLedgerAccountStatement',
      access: 'read',
      targets: [{ type: 'ledger_account', key }],
    });
    ctx.body = await getLedgerAccountStatement({
      ledger,
      key,
      from: oneQueryValue(ctx, 'from'),
      to: oneQueryValue(ctx, 'to'),
      groupBy: oneQueryValue(ctx, 'group_by'),
    });
  }
);

export { ledgersRouter, oneQueryValue };

import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import {
  getLedgerTransfer,
  listLedgerTransfers,
} from 'src/lib/ledgerTransferReads';
import {
  createLedgerTransfer,
  createLedgerTransferBatch,
  type ReversalBody,
  reverseLedgerTransfer,
  type TransferBody,
} from 'src/lib/ledgerTransfers';

import { parsePagination } from './helpers';
import { idempotencyKeyOf } from './idempotencyKey';
import { type LedgerTarget, requireLedger } from './ledgerAccess';
import { parseStringQuery } from './queryParams';

const ledgerTransfersRouter = new Router<Context>();

const CREATE_TRANSFER = 'ledgers:CreateLedgerTransfer';

/** Asked beside the route's own action, on what a flagged write debits. */
const OVERDRAW = 'ledgers:OverdrawLedgerAccount';

/**
 * Authorizes `action` on `targets`, and the overdraw on `overdrawn`, the
 * targets of the writes that set `allow_below_min_balance`.
 */
const requireTransferWrite = async (args: {
  ctx: Context;
  action: string;
  targets: LedgerTarget[];
  overdrawn: LedgerTarget[];
}) => {
  const access = await requireLedger({
    ctx: args.ctx,
    action: args.action,
    access: 'write',
    targets: args.targets,
  });
  if (args.overdrawn.length === 0) return access;
  return requireLedger({
    ctx: args.ctx,
    action: OVERDRAW,
    access: 'write',
    targets: args.overdrawn,
  });
};

const sourcesOf = (transfers: TransferBody[]): LedgerTarget[] => {
  return [
    ...new Set(
      transfers.map((transfer) => {
        return transfer.from;
      })
    ),
  ].map((key) => {
    return { type: 'ledger_account' as const, key };
  });
};

const flagged = <T extends { allow_below_min_balance?: boolean }>(
  bodies: T[]
): T[] => {
  return bodies.filter((body) => {
    return body.allow_below_min_balance === true;
  });
};

ledgerTransfersRouter.post(
  '/ledgers/:ledger_id/transfers',
  async (ctx: Context) => {
    const body = ctx.request.body as TransferBody;
    const { ledger } = await requireTransferWrite({
      ctx,
      action: CREATE_TRANSFER,
      targets: sourcesOf([body]),
      overdrawn: sourcesOf(flagged([body])),
    });
    const { transfer, created } = await createLedgerTransfer({
      ledger,
      body,
      idempotencyKey: idempotencyKeyOf(ctx),
    });
    ctx.status = created ? 201 : 200;
    ctx.body = transfer;
  }
);

ledgerTransfersRouter.post(
  '/ledgers/:ledger_id/transfer-batches',
  async (ctx: Context) => {
    const body = ctx.request.body as { transfers: TransferBody[] };
    const { ledger } = await requireTransferWrite({
      ctx,
      action: CREATE_TRANSFER,
      targets: sourcesOf(body.transfers),
      overdrawn: sourcesOf(flagged(body.transfers)),
    });
    const { transfers, created } = await createLedgerTransferBatch({
      ledger,
      transfers: body.transfers,
      idempotencyKey: idempotencyKeyOf(ctx),
    });
    ctx.status = created ? 201 : 200;
    ctx.body = {
      transfer_ids: transfers.map((transfer) => {
        return transfer.id;
      }),
    };
  }
);

ledgerTransfersRouter.get(
  '/ledgers/:ledger_id/transfers',
  async (ctx: Context) => {
    const { ledger } = await requireLedger({
      ctx,
      action: 'ledgers:ListLedgerTransfers',
      access: 'read',
      targets: [{ type: 'ledger_transfer' }],
    });
    ctx.body = await listLedgerTransfers({
      ledger,
      account: parseStringQuery({ ctx, name: 'account' }),
      ...parsePagination(ctx),
    });
  }
);

ledgerTransfersRouter.get(
  '/ledgers/:ledger_id/transfers/:transfer_id',
  async (ctx: Context) => {
    const id: string = ctx.params.transfer_id;
    const { ledger } = await requireLedger({
      ctx,
      action: 'ledgers:GetLedgerTransfer',
      access: 'read',
      targets: [{ type: 'ledger_transfer', id }],
    });
    ctx.body = await getLedgerTransfer({ ledger, id });
  }
);

ledgerTransfersRouter.post(
  '/ledgers/:ledger_id/transfers/:transfer_id/reverse',
  async (ctx: Context) => {
    const id: string = ctx.params.transfer_id;
    const body = ctx.request.body as ReversalBody;
    const target: LedgerTarget = { type: 'ledger_transfer', id };
    const { ledger } = await requireTransferWrite({
      ctx,
      action: 'ledgers:ReverseLedgerTransfer',
      targets: [target],
      overdrawn: flagged([body]).map(() => {
        return target;
      }),
    });
    const { transfer, created } = await reverseLedgerTransfer({
      ledger,
      id,
      body,
      idempotencyKey: idempotencyKeyOf(ctx),
    });
    ctx.status = created ? 201 : 200;
    ctx.body = transfer;
  }
);

export { ledgerTransfersRouter };

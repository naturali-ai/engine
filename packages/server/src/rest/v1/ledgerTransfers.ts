import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import {
  getLedgerTransfer,
  listLedgerTransfers,
} from 'src/lib/ledgerTransferReads';
import {
  createLedgerTransfer,
  createLedgerTransferBatch,
  reverseLedgerTransfer,
  type TransferBody,
} from 'src/lib/ledgerTransfers';

import { parsePagination } from './helpers';
import { idempotencyKeyOf } from './idempotencyKey';
import { requireLedger } from './ledgerAccess';
import { oneQueryValue } from './ledgers';

const ledgerTransfersRouter = new Router<Context>();

const CREATE_TRANSFER = 'ledgers:CreateLedgerTransfer';

ledgerTransfersRouter.post(
  '/ledgers/:ledger_id/transfers',
  async (ctx: Context) => {
    const body = ctx.request.body as TransferBody;
    const { ledger } = await requireLedger({
      ctx,
      action: CREATE_TRANSFER,
      access: 'write',
      targets: [
        {
          type: 'ledger_account',
          key: body.from,
        },
      ],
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
    const sources = new Set(
      body.transfers.map((transfer) => {
        return transfer.from;
      })
    );
    const { ledger } = await requireLedger({
      ctx,
      action: CREATE_TRANSFER,
      access: 'write',
      targets: [...sources].map((key) => {
        return { type: 'ledger_account' as const, key };
      }),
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
      account: oneQueryValue(ctx, 'account'),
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
    const { ledger } = await requireLedger({
      ctx,
      action: 'ledgers:ReverseLedgerTransfer',
      access: 'write',
      targets: [{ type: 'ledger_transfer', id }],
    });
    const { transfer, created } = await reverseLedgerTransfer({
      ledger,
      id,
      body: ctx.request.body as TransferBody,
      idempotencyKey: idempotencyKeyOf(ctx),
    });
    ctx.status = created ? 201 : 200;
    ctx.body = transfer;
  }
);

export { ledgerTransfersRouter };

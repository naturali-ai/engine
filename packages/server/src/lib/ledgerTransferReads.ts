import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { notFound } from '../errors';
import { accountRowsByKey } from './ledgerAccounts';
import { formatLedgerAmount } from './ledgerAmounts';
import type { LedgerRow } from './ledgers';
import { paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { projectResourceSrn } from './srnNames';

registerResourceFieldMap({
  resourceType: 'ledger_transfer',
  parentType: 'ledger',
  publicIdColumn: { column: 'publicId' },
});

export type TransferRow = InstanceType<typeof db.LedgerTransfer>;

const transferIncludes = () => {
  return [
    { model: db.LedgerAccount, as: 'fromAccount', attributes: ['key'] },
    { model: db.LedgerAccount, as: 'toAccount', attributes: ['key'] },
    { model: db.LedgerTransfer, as: 'reverses', attributes: ['publicId'] },
  ];
};

export const mapTransfer = (args: { ledger: LedgerRow; row: TransferRow }) => {
  const { ledger, row } = args;
  return {
    id: row.publicId,
    srn: projectResourceSrn({
      type: 'ledger_transfer',
      id: row.publicId,
      projectId: ledger.project?.publicId,
      parent: { type: 'ledger', id: ledger.publicId },
    }),
    ledger_id: ledger.publicId,
    from: row.fromAccount?.key,
    to: row.toAccount?.key,
    amount: formatLedgerAmount({ minor: row.amount, scale: ledger.scale }),
    external_ref: row.externalRef ?? null,
    description: row.description ?? null,
    metadata: row.metadata ?? undefined,
    reverses_transfer_id: row.reverses?.publicId ?? null,
    allow_below_min_balance: row.allowBelowMinBalance,
    created_at: row.createdAt,
  };
};

export type MappedLedgerTransfer = ReturnType<typeof mapTransfer>;

/** The transfers of `ids`, mapped, in the order of `ids`. */
export const mapTransferIds = async (args: {
  ledger: LedgerRow;
  ids: number[];
}): Promise<MappedLedgerTransfer[]> => {
  const rows = await db.LedgerTransfer.findAll({
    where: { id: { [Op.in]: args.ids } },
    include: transferIncludes(),
  });
  const byId = new Map(
    rows.map((row) => {
      return [row.id as number, row] as const;
    })
  );
  return args.ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [mapTransfer({ ledger: args.ledger, row })] : [];
  });
};

export const findTransferRow = (args: {
  ledger: LedgerRow;
  id: string;
}): Promise<TransferRow | null> => {
  return db.LedgerTransfer.findOne({
    where: { ledgerId: args.ledger.id, publicId: args.id },
    include: transferIncludes(),
  });
};

export const transferNotFound = (id: string) => {
  return notFound({ noun: 'Transfer', id });
};

export const getLedgerTransfer = async (args: {
  ledger: LedgerRow;
  id: string;
}): Promise<MappedLedgerTransfer> => {
  const row = await findTransferRow(args);
  if (!row) throw transferNotFound(args.id);
  return mapTransfer({ ledger: args.ledger, row });
};

/** Newest first; `account` narrows to the transfers that name it either side. */
export const listLedgerTransfers = async (args: {
  ledger: LedgerRow;
  account?: string;
  limit?: number;
  cursor?: string;
}) => {
  const where: Record<string | symbol, unknown> = { ledgerId: args.ledger.id };
  if (args.account !== undefined) {
    const accounts = await accountRowsByKey({
      ledger: args.ledger,
      keys: [args.account],
    });
    const accountId = accounts.get(args.account)?.id;
    where[Op.or] = [{ fromAccountId: accountId }, { toAccountId: accountId }];
  }
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { ledger: args.ledger.publicId, account: args.account },
    where,
    order: [['createdAt', 'DESC']],
    model: db.LedgerTransfer,
    query: ({ where: pageWhere, limit, order }) => {
      return db.LedgerTransfer.findAll({
        where: pageWhere,
        include: transferIncludes(),
        order,
        limit,
      });
    },
    map: (row) => {
      return mapTransfer({ ledger: args.ledger, row });
    },
  });
};

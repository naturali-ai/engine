import { db } from '../db';
import { DomainError } from '../errors';
import {
  accountNotFound,
  type AccountRow,
  findAccountRow,
  isBounded,
  SIGNED_AMOUNT_SQL,
} from './ledgerAccounts';
import { formatLedgerAmount } from './ledgerAmounts';
import type { LedgerRow } from './ledgers';
import { paginatedList } from './pagination';
import {
  applyFilterWhere,
  compileStructuredWhere,
  type StructuredFilter,
} from './structuredFilter';

type EntryRow = InstanceType<typeof db.LedgerEntry> & {
  transfer?: { publicId: string };
};

const loadAccount = async (args: {
  ledger: LedgerRow;
  key: string;
}): Promise<AccountRow> => {
  const row = await findAccountRow(args);
  if (!row) throw accountNotFound(args.key);
  return row;
};

/**
 * An unbounded account's running balance, summed over its entries up to
 * each one; a bounded account's entries carry theirs.
 */
const RUNNING_BALANCE = `(SELECT COALESCE(SUM(${SIGNED_AMOUNT_SQL}), 0)::text
   FROM "ledger_entries" e
  WHERE e."account_id" = "LedgerEntry"."account_id"
    AND e."id" <= "LedgerEntry"."id")`;

/** Newest first, narrowed by the transfer's `metadata`. */
export const listLedgerAccountEntries = async (args: {
  ledger: LedgerRow;
  key: string;
  metadata?: StructuredFilter;
  limit?: number;
  cursor?: string;
}) => {
  const account = await loadAccount(args);
  const where: Record<string, unknown> = { accountId: account.id };
  applyFilterWhere({
    where,
    fragments: compileStructuredWhere({
      filter: args.metadata,
      attribute: 'metadata',
      column: '"LedgerEntry"."metadata"',
    }),
  });
  const bounded = isBounded(account);
  const scale = args.ledger.scale;
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      ledger: args.ledger.publicId,
      account: account.key,
      metadata: args.metadata,
    },
    where,
    order: [['id', 'DESC']],
    tiebreak: [],
    query: ({ where: pageWhere, limit, order }) => {
      return db.LedgerEntry.findAll({
        where: pageWhere,
        attributes: {
          include: bounded
            ? []
            : [[db.sequelize.literal(RUNNING_BALANCE), 'runningBalance']],
        },
        include: [
          {
            model: db.LedgerTransfer,
            as: 'transfer',
            attributes: ['publicId'],
          },
        ],
        order,
        limit,
      }) as Promise<EntryRow[]>;
    },
    map: (row) => {
      const running: unknown = row.get('runningBalance');
      const balanceAfter =
        row.balanceAfter ?? (typeof running === 'string' ? running : null);
      return {
        transfer_id: row.transfer?.publicId,
        direction: row.direction,
        amount: formatLedgerAmount({ minor: row.amount, scale }),
        balance_after:
          balanceAfter === null
            ? null
            : formatLedgerAmount({ minor: balanceAfter, scale }),
        counterparty: row.counterparty,
        external_ref: row.externalRef ?? null,
        metadata: row.metadata ?? undefined,
        created_at: row.createdAt,
      };
    },
  });
};

const readInstant = (args: { value: unknown; field: string }): Date => {
  const date =
    typeof args.value === 'string' ? new Date(args.value) : new Date(NaN);
  if (Number.isNaN(date.getTime())) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.field} must be an ISO 8601 date-time.`,
      { field: args.field }
    );
  }
  return date;
};

/** `metadata.<key>`, the one grouping a statement takes. */
const readGroupBy = (value: unknown): string | null => {
  if (value === undefined) return null;
  const key =
    typeof value === 'string' && value.startsWith('metadata.')
      ? value.slice('metadata.'.length)
      : '';
  if (key === '') {
    throw new DomainError(
      'VALIDATION_FAILED',
      'group_by must be metadata.<key>, such as metadata.project_id.',
      { field: 'group_by' }
    );
  }
  return key;
};

type Sums = { credits: string; debits: string };

/**
 * Opening balance, credits, debits and closing balance over `[from, to)`,
 * summed from the account's entries; `group_by` splits the credits and
 * debits by a metadata value, the groups summing to the totals.
 */
export const getLedgerAccountStatement = async (args: {
  ledger: LedgerRow;
  key: string;
  from: unknown;
  to: unknown;
  groupBy?: unknown;
}) => {
  const from = readInstant({ value: args.from, field: 'from' });
  const to = readInstant({ value: args.to, field: 'to' });
  if (to < from) {
    throw new DomainError('VALIDATION_FAILED', 'to must not precede from.', {
      field: 'to',
    });
  }
  const groupKey = readGroupBy(args.groupBy);
  const account = await loadAccount(args);
  const replacements = { accountId: account.id, from, to, groupKey };
  const inPeriod = `e."created_at" >= :from AND e."created_at" < :to`;
  const periodSums = `COALESCE(SUM(CASE WHEN e."direction" = 'credit' AND ${inPeriod} THEN e."amount" END), 0)::text AS credits,
            COALESCE(SUM(CASE WHEN e."direction" = 'debit' AND ${inPeriod} THEN e."amount" END), 0)::text AS debits`;
  const [[totals]] = (await db.sequelize.query(
    `SELECT COALESCE(SUM(CASE WHEN e."created_at" < :from THEN ${SIGNED_AMOUNT_SQL} END), 0)::text AS opening,
            ${periodSums}
       FROM "ledger_entries" e
      WHERE e."account_id" = :accountId AND e."created_at" < :to`,
    { replacements }
  )) as [Array<Sums & { opening: string }>, unknown];
  const scale = args.ledger.scale;
  const amount = (minor: bigint | string) => {
    return formatLedgerAmount({ minor, scale });
  };
  const closing =
    BigInt(totals.opening) + BigInt(totals.credits) - BigInt(totals.debits);
  const statement = {
    ledger_id: args.ledger.publicId,
    account: account.key,
    from,
    to,
    opening_balance: amount(totals.opening),
    credits: amount(totals.credits),
    debits: amount(totals.debits),
    closing_balance: amount(closing),
  };
  if (groupKey === null) return statement;
  const [groups] = (await db.sequelize.query(
    `SELECT e."metadata" ->> :groupKey AS value, ${periodSums}
       FROM "ledger_entries" e
      WHERE e."account_id" = :accountId AND ${inPeriod}
      GROUP BY 1
      ORDER BY 1 NULLS LAST`,
    { replacements }
  )) as [Array<Sums & { value: string | null }>, unknown];
  return {
    ...statement,
    group_by: `metadata.${groupKey}`,
    groups: groups.map((group) => {
      return {
        value: group.value,
        credits: amount(group.credits),
        debits: amount(group.debits),
      };
    }),
  };
};

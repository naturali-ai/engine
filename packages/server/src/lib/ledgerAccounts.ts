import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { formatLedgerAmount, parseLedgerDecimal } from './ledgerAmounts';
import { ledgerHasTransfers, type LedgerRow } from './ledgers';
import { readNullableMetadataBag } from './metadataBag';
import { paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { readSrnKey } from './srnKey';
import { projectResourceSrn } from './srnNames';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:ledgers');

registerResourceFieldMap({
  resourceType: 'ledger_account',
  parentType: 'ledger',
  publicIdColumn: { column: 'key' },
});

export type AccountRow = InstanceType<typeof db.LedgerAccount>;

export const LEDGER_ACCOUNT_STATUSES = ['active', 'frozen'] as const;

type AccountStatus = (typeof LEDGER_ACCOUNT_STATUSES)[number];

/** What an account reads as: the counter when bounded, else its entries' sum. */
type AccountBalance = { balance: bigint; updatedAt: Date | null };

export const readAccountKey = (value: string): string => {
  return readSrnKey({ value, noun: 'account' });
};

export const accountNotFound = (key: string): DomainError => {
  return notFound({ noun: 'Account', id: key });
};

export const isBounded = (row: AccountRow): boolean => {
  return row.minBalance !== null;
};

export const ledgerAccountSrn = (args: {
  ledger: LedgerRow;
  key: string;
}): string => {
  return projectResourceSrn({
    type: 'ledger_account',
    id: args.key,
    projectId: args.ledger.project?.publicId,
    parent: { type: 'ledger', id: args.ledger.publicId },
  });
};

/** The signed sum of entries, in SQL, for `e`, an alias of `ledger_entries`. */
export const SIGNED_AMOUNT_SQL = `CASE WHEN e."direction" = 'credit' THEN e."amount" ELSE -e."amount" END`;

/** Whether an account `key` of any ledger holds, or owes, anything. */
export const holdsBalance = async (args: {
  key: string;
  transaction: Transaction;
}): Promise<boolean> => {
  const [rows] = await db.sequelize.query(
    `SELECT 1 FROM ledger_accounts a
      WHERE a.key = :key
        AND CASE WHEN a.min_balance IS NULL
                 THEN (SELECT COALESCE(SUM(${SIGNED_AMOUNT_SQL}), 0)
                         FROM ledger_entries e WHERE e.account_id = a.id)
                 ELSE a.balance END <> 0
      LIMIT 1`,
    { replacements: { key: args.key }, transaction: args.transaction }
  );
  return rows.length > 0;
};

/** The balances of `rows`, one query for every unbounded row among them. */
const UNSUMMED: AccountBalance = { balance: 0n, updatedAt: null };

const accountBalances = async (
  rows: AccountRow[]
): Promise<Map<number, AccountBalance>> => {
  const balances = new Map<number, AccountBalance>();
  const summed: number[] = [];
  for (const row of rows) {
    if (isBounded(row)) {
      balances.set(row.id as number, {
        balance: BigInt(row.balance),
        updatedAt: row.balanceUpdatedAt,
      });
    } else {
      summed.push(row.id as number);
      balances.set(row.id as number, { balance: 0n, updatedAt: null });
    }
  }
  if (summed.length === 0) return balances;
  const [sums] = (await db.sequelize.query(
    `SELECT e."account_id" AS account_id,
            COALESCE(SUM(${SIGNED_AMOUNT_SQL}), 0)::text AS balance,
            MAX(e."created_at") AS updated_at
       FROM "ledger_entries" e
      WHERE e."account_id" IN (:ids)
      GROUP BY e."account_id"`,
    { replacements: { ids: summed } }
  )) as [
    Array<{ account_id: number; balance: string; updated_at: Date }>,
    unknown,
  ];
  for (const sum of sums) {
    balances.set(Number(sum.account_id), {
      balance: BigInt(sum.balance),
      updatedAt: new Date(sum.updated_at),
    });
  }
  return balances;
};

const mapAccount = (args: {
  ledger: LedgerRow;
  row: AccountRow;
  balance: AccountBalance;
}) => {
  const { ledger, row, balance } = args;
  return {
    srn: ledgerAccountSrn({ ledger, key: row.key }),
    ledger_id: ledger.publicId,
    key: row.key,
    balance: formatLedgerAmount({
      minor: balance.balance,
      scale: ledger.scale,
    }),
    min_balance:
      row.minBalance === null
        ? null
        : formatLedgerAmount({ minor: row.minBalance, scale: ledger.scale }),
    status: row.status,
    metadata: row.metadata ?? undefined,
    balance_updated_at: balance.updatedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedLedgerAccount = ReturnType<typeof mapAccount>;

const mapAccountRows = async (args: {
  ledger: LedgerRow;
  rows: AccountRow[];
}): Promise<MappedLedgerAccount[]> => {
  const balances = await accountBalances(args.rows);
  return args.rows.map((row) => {
    return mapAccount({
      ledger: args.ledger,
      row,
      balance: balances.get(row.id as number) ?? UNSUMMED,
    });
  });
};

export const findAccountRow = (args: {
  ledger: LedgerRow;
  key: string;
}): Promise<AccountRow | null> => {
  return db.LedgerAccount.findOne({
    where: { ledgerId: args.ledger.id, key: readAccountKey(args.key) },
  });
};

export const getLedgerAccount = async (args: {
  ledger: LedgerRow;
  key: string;
}): Promise<MappedLedgerAccount> => {
  const row = await findAccountRow(args);
  if (!row) throw accountNotFound(args.key);
  const [mapped] = await mapAccountRows({ ledger: args.ledger, rows: [row] });
  return mapped;
};

const readStatus = (value: unknown): AccountStatus => {
  const status = LEDGER_ACCOUNT_STATUSES.find((candidate) => {
    return candidate === value;
  });
  if (!status) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `status must be one of ${LEDGER_ACCOUNT_STATUSES.join(', ')}.`,
      { field: 'status' }
    );
  }
  return status;
};

const readMinBalance = (args: {
  ledger: LedgerRow;
  value: unknown;
}): string | null => {
  if (args.value === null) return null;
  return parseLedgerDecimal({
    value: args.value,
    scale: args.ledger.scale,
    field: 'min_balance',
  }).toString();
};

/**
 * Whether an account has a floor is set when it is created: a bounded
 * account's balance is a counter its transfers lock, an unbounded one's is
 * summed from entries no transfer locks, and no write can move between the
 * two without a transfer in flight escaping the counter.
 */
const assertFloorKept = (args: {
  row: AccountRow;
  minBalance: string | null;
}): void => {
  if ((args.row.minBalance === null) === (args.minBalance === null)) return;
  throw new DomainError(
    'VALIDATION_FAILED',
    args.minBalance === null
      ? 'min_balance cannot be cleared: whether an account has a floor is set when it is created.'
      : 'min_balance cannot be set on an unbounded account: whether an account has a floor is set when it is created.',
    { field: 'min_balance' }
  );
};

type AccountWrite = {
  ledger: LedgerRow;
  key: string;
  minBalance?: unknown;
  status?: unknown;
  metadata?: unknown;
};

const updateAccount = async (args: AccountWrite & { row: AccountRow }) => {
  const updates: Record<string, unknown> = {};
  if (args.minBalance !== undefined) {
    const minBalance = readMinBalance({
      ledger: args.ledger,
      value: args.minBalance,
    });
    assertFloorKept({ row: args.row, minBalance });
    updates.minBalance = minBalance;
  }
  if (args.status !== undefined) updates.status = readStatus(args.status);
  const metadata = readNullableMetadataBag(args.metadata);
  if (metadata !== undefined) updates.metadata = metadata;
  await args.row.update(updates);
};

/**
 * Creates the account at `key`, or updates it. The only way an account comes
 * to exist: a transfer naming an unknown key is `404`. A new account's floor
 * defaults to zero; `null` makes it unbounded.
 */
export const putLedgerAccount = async (
  args: AccountWrite
): Promise<{ account: MappedLedgerAccount; created: boolean }> => {
  const key = readAccountKey(args.key);
  log('putLedgerAccount: ledger=%s key=%s', args.ledger.publicId, key);
  const existing = await findAccountRow({ ledger: args.ledger, key });
  if (existing) {
    await updateAccount({ ...args, row: existing });
    return {
      account: await getLedgerAccount({ ledger: args.ledger, key }),
      created: false,
    };
  }
  const metadata = readNullableMetadataBag(args.metadata);
  const fields = {
    ledgerId: args.ledger.id,
    key,
    minBalance:
      args.minBalance === undefined
        ? '0'
        : readMinBalance({ ledger: args.ledger, value: args.minBalance }),
    status: args.status === undefined ? 'active' : readStatus(args.status),
    metadata: metadata ?? null,
  };
  try {
    await db.LedgerAccount.create(fields);
  } catch (error) {
    // A concurrent put created the key first; this one updates it.
    if (!isUniqueViolation(error)) throw error;
    return putLedgerAccount(args);
  }
  return {
    account: await getLedgerAccount({ ledger: args.ledger, key }),
    created: true,
  };
};

export const listLedgerAccounts = async (args: {
  ledger: LedgerRow;
  limit?: number;
  cursor?: string;
}) => {
  let balances = new Map<number, AccountBalance>();
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { ledger: args.ledger.publicId },
    where: { ledgerId: args.ledger.id },
    order: [['key', 'ASC']],
    tiebreak: [],
    model: db.LedgerAccount,
    query: async ({ where, limit, order }) => {
      const rows = await db.LedgerAccount.findAll({ where, order, limit });
      balances = await accountBalances(rows);
      return rows;
    },
    map: (row) => {
      return mapAccount({
        ledger: args.ledger,
        row,
        balance: balances.get(row.id as number) ?? UNSUMMED,
      });
    },
  });
};

/**
 * Deletes an account no transfer names. The row lock waits out a transfer in
 * flight, whose entry insert holds a key-share lock on the account.
 */
export const deleteLedgerAccount = async (args: {
  ledger: LedgerRow;
  key: string;
}): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    const row = await db.LedgerAccount.findOne({
      where: { ledgerId: args.ledger.id, key: readAccountKey(args.key) },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!row) return;
    const entry = await db.LedgerEntry.findOne({
      where: { accountId: row.id },
      attributes: ['id'],
      transaction,
    });
    if (entry) throw ledgerHasTransfers({ noun: 'account' });
    await row.destroy({ transaction });
  });
};

/** The rows of `keys` in the ledger; a key it does not hold is `404`. */
export const accountRowsByKey = async (args: {
  ledger: LedgerRow;
  keys: string[];
}): Promise<Map<string, AccountRow>> => {
  const keys = [...new Set(args.keys.map(readAccountKey))];
  const rows = await db.LedgerAccount.findAll({
    where: { ledgerId: args.ledger.id, key: { [Op.in]: keys } },
  });
  const byKey = new Map(
    rows.map((row) => {
      return [row.key, row] as const;
    })
  );
  for (const key of keys) {
    if (!byKey.has(key)) throw accountNotFound(key);
  }
  return byKey;
};

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { accountNotFound, type AccountRow, isBounded } from './ledgerAccounts';
import { formatLedgerAmount } from './ledgerAmounts';
import type { LedgerRow } from './ledgers';
import {
  assertDrafts,
  claimedTransfers,
  sameExternalRef,
  type TransferClaim,
  type TransferDraft,
} from './ledgerTransferDrafts';
import { isUniqueViolationOf } from './uniqueViolation';

/**
 * The one writer of transfers and entries. Every bounded account a write
 * touches is locked, in id order, and its counter moved in the same
 * transaction, so concurrent transfers never cross a floor. An unbounded
 * account is neither locked nor counted: its balance is its entries' sum.
 */

const log = createDebug('naturali-engine:ledgers');

export type { TransferClaim, TransferDraft };

/**
 * `enforce` refuses a debit below the source's `min_balance`;
 * `allow_below_min` writes it anyway, for an internal caller only
 * (`lib/ledgerInternal.ts`).
 */
export type FloorMode = 'enforce' | 'allow_below_min';

const EXTERNAL_REF_INDEX = 'ledger_transfers_ledger_id_external_ref_unique';
const IDEMPOTENCY_INDEX = 'ledger_transfers_ledger_id_idempotency_unique';

const accountsOf = async (args: {
  ledger: LedgerRow;
  drafts: TransferDraft[];
  transaction: Transaction;
}): Promise<Map<string, AccountRow>> => {
  const keys = [
    ...new Set(
      args.drafts.flatMap((draft) => {
        return [draft.from, draft.to];
      })
    ),
  ];
  const rows = await db.LedgerAccount.findAll({
    where: { ledgerId: args.ledger.id, key: { [Op.in]: keys } },
    transaction: args.transaction,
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

/** The bounded accounts among `rows`, locked in id order and read fresh. */
const lockBounded = async (args: {
  rows: AccountRow[];
  transaction: Transaction;
}): Promise<Map<number, AccountRow>> => {
  const ids = [
    ...new Set(
      args.rows.filter(isBounded).map((row) => {
        return row.id as number;
      })
    ),
  ];
  if (ids.length === 0) return new Map();
  const locked = await db.LedgerAccount.findAll({
    where: { id: { [Op.in]: ids } },
    order: [['id', 'ASC']],
    lock: args.transaction.LOCK.NO_KEY_UPDATE,
    transaction: args.transaction,
  });
  return new Map(
    locked.map((row) => {
      return [row.id as number, row] as const;
    })
  );
};

type Posting = {
  draft: TransferDraft;
  fromAfter: bigint | null;
  toAfter: bigint | null;
};

/** Each draft's balances after it, checked against the source's floor. */
const post = (args: {
  ledger: LedgerRow;
  drafts: TransferDraft[];
  accounts: Map<string, AccountRow>;
  locked: Map<number, AccountRow>;
  floor: FloorMode;
}): { postings: Posting[]; counters: Map<number, bigint> } => {
  const counters = new Map<number, bigint>();
  for (const [id, row] of args.locked) counters.set(id, BigInt(row.balance));
  const fresh = (key: string): AccountRow => {
    const row = args.accounts.get(key) as AccountRow;
    return args.locked.get(row.id as number) ?? row;
  };
  const postings = args.drafts.map((draft): Posting => {
    const from = fresh(draft.from);
    const to = fresh(draft.to);
    if (from.status === 'frozen') {
      throw new DomainError(
        'LEDGER_ACCOUNT_FROZEN',
        `Account '${from.key}' is frozen; no transfer debits it.`,
        { account: from.key }
      );
    }
    let fromAfter: bigint | null = null;
    if (from.minBalance !== null) {
      const balance = counters.get(from.id as number) ?? 0n;
      fromAfter = balance - draft.amount;
      if (args.floor === 'enforce' && fromAfter < BigInt(from.minBalance)) {
        const scale = args.ledger.scale;
        throw new DomainError(
          'LEDGER_INSUFFICIENT_BALANCE',
          `Account '${from.key}' cannot go below its min_balance.`,
          {
            account: from.key,
            balance: formatLedgerAmount({ minor: balance, scale }),
            min_balance: formatLedgerAmount({ minor: from.minBalance, scale }),
            amount: formatLedgerAmount({ minor: draft.amount, scale }),
          }
        );
      }
      counters.set(from.id as number, fromAfter);
    }
    let toAfter: bigint | null = null;
    if (to.minBalance !== null) {
      toAfter = (counters.get(to.id as number) ?? 0n) + draft.amount;
      counters.set(to.id as number, toAfter);
    }
    return { draft, fromAfter, toAfter };
  });
  return { postings, counters };
};

/** The debit and the credit one transfer writes. */
const entriesOf = (args: {
  ledger: LedgerRow;
  transferId: number;
  draft: TransferDraft;
  from: AccountRow;
  to: AccountRow;
  fromAfter: bigint | null;
  toAfter: bigint | null;
}): Record<string, unknown>[] => {
  const shared = {
    ledgerId: args.ledger.id,
    transferId: args.transferId,
    amount: args.draft.amount.toString(),
    externalRef: args.draft.externalRef,
    metadata: args.draft.metadata,
  };
  return [
    {
      ...shared,
      accountId: args.from.id,
      direction: 'debit',
      balanceAfter: args.fromAfter?.toString() ?? null,
      counterparty: args.to.key,
    },
    {
      ...shared,
      accountId: args.to.id,
      direction: 'credit',
      balanceAfter: args.toAfter?.toString() ?? null,
      counterparty: args.from.key,
    },
  ];
};

const record = async (args: {
  ledger: LedgerRow;
  postings: Posting[];
  accounts: Map<string, AccountRow>;
  counters: Map<number, bigint>;
  claim: TransferClaim | null;
  transaction: Transaction;
}): Promise<number[]> => {
  const { transaction } = args;
  const ids: number[] = [];
  const entries: Record<string, unknown>[] = [];
  for (const [
    position,
    { draft, fromAfter, toAfter },
  ] of args.postings.entries()) {
    const from = args.accounts.get(draft.from) as AccountRow;
    const to = args.accounts.get(draft.to) as AccountRow;
    const transfer = await db.LedgerTransfer.create(
      {
        ledgerId: args.ledger.id,
        fromAccountId: from.id,
        toAccountId: to.id,
        amount: draft.amount.toString(),
        externalRef: draft.externalRef,
        description: draft.description,
        metadata: draft.metadata,
        reversesTransferId: draft.reversesTransferId,
        idempotencyKey: args.claim?.key ?? null,
        idempotencyDigest: args.claim?.digest ?? null,
        idempotencyPosition: position,
      },
      { transaction }
    );
    ids.push(transfer.id as number);
    entries.push(
      ...entriesOf({
        ledger: args.ledger,
        transferId: transfer.id as number,
        draft,
        from,
        to,
        fromAfter,
        toAfter,
      })
    );
  }
  await db.LedgerEntry.bulkCreate(entries, { transaction });
  const now = new Date();
  for (const [id, balance] of args.counters) {
    await db.LedgerAccount.update(
      { balance: balance.toString(), balanceUpdatedAt: now },
      { where: { id }, transaction }
    );
  }
  return ids;
};

const attempt = (args: {
  ledger: LedgerRow;
  drafts: TransferDraft[];
  floor: FloorMode;
  claim: TransferClaim | null;
  within?: Transaction;
}): Promise<{ ids: number[]; created: boolean }> => {
  // Inside `within`, a savepoint: a refused or replayed write leaves the
  // caller's transaction usable.
  const options = args.within ? { transaction: args.within } : {};
  return db.sequelize.transaction(options, async (transaction) => {
    const accounts = await accountsOf({ ...args, transaction });
    const replayed: (number | null)[] = [];
    for (const draft of args.drafts) {
      replayed.push(
        await sameExternalRef({ ledger: args.ledger, draft, transaction })
      );
    }
    const pending = args.drafts.filter((_draft, index) => {
      return replayed[index] === null;
    });
    if (pending.length === 0) {
      return { ids: replayed as number[], created: false };
    }
    const locked = await lockBounded({
      rows: pending.flatMap((draft) => {
        return [
          accounts.get(draft.from) as AccountRow,
          accounts.get(draft.to) as AccountRow,
        ];
      }),
      transaction,
    });
    const { postings, counters } = post({
      ledger: args.ledger,
      drafts: pending,
      accounts,
      locked,
      floor: args.floor,
    });
    const written = await record({
      ...args,
      postings,
      accounts,
      counters,
      transaction,
    });
    const ids = replayed.map((id) => {
      return id ?? (written.shift() as number);
    });
    return { ids, created: true };
  });
};

/**
 * Writes `drafts`, all or none. A key the ledger already holds replays what
 * it wrote; a draft whose `external_ref` names a transfer of the same values
 * replays that transfer. `within` writes in the caller's transaction.
 */
export const writeLedgerTransfers = async (args: {
  ledger: LedgerRow;
  drafts: TransferDraft[];
  floor: FloorMode;
  claim: TransferClaim | null;
  within?: Transaction;
}): Promise<{ ids: number[]; created: boolean }> => {
  assertDrafts(args.drafts);
  log(
    'writeLedgerTransfers: ledger=%s count=%d floor=%s',
    args.ledger.publicId,
    args.drafts.length,
    args.floor
  );
  const claim = args.claim;
  if (claim) {
    const ids = await claimedTransfers({ ledger: args.ledger, claim });
    if (ids) return { ids, created: false };
  }
  try {
    return await attempt(args);
  } catch (error) {
    // A concurrent request took the key or the reference first; its write
    // is what this one replays.
    if (claim && isUniqueViolationOf({ error, index: IDEMPOTENCY_INDEX })) {
      const ids = await claimedTransfers({ ledger: args.ledger, claim });
      if (ids) return { ids, created: false };
    }
    if (isUniqueViolationOf({ error, index: EXTERNAL_REF_INDEX })) {
      return attempt(args);
    }
    throw error;
  }
};

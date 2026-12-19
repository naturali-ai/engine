import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { ceilLedgerDecimal, formatLedgerAmount } from './ledgerAmounts';
import { type LedgerRow, ledgers } from './ledgers';
import {
  type MappedLedgerTransfer,
  mapTransferIds,
} from './ledgerTransferReads';
import {
  type TransferDraft,
  writeLedgerTransfers,
} from './ledgerTransferWrite';

/**
 * Transfers only the server itself writes: a debit that may cross the
 * source's `min_balance`, such as a charge already incurred. No route or
 * tool imports this module (`tests/harness/ledgerBoundary.test.mjs`), so no
 * caller's request reaches the mode.
 */

type DraftFields = {
  from: string;
  to: string;
  /** Minor units, above zero. */
  amount: bigint;
  externalRef?: string;
  description?: string;
  metadata?: Record<string, unknown>;
};

const draftOf = (args: DraftFields): TransferDraft => {
  return {
    from: args.from,
    to: args.to,
    amount: args.amount,
    externalRef: args.externalRef ?? null,
    description: args.description ?? null,
    metadata: args.metadata ?? null,
    reversesTransferId: null,
  };
};

export const transferAllowingBelowMin = async (
  args: DraftFields & { ledgerId: string }
): Promise<{ transfer: MappedLedgerTransfer; created: boolean }> => {
  const ledger = await ledgers.getByPublicId({ id: args.ledgerId });
  const { ids, created } = await writeLedgerTransfers({
    ledger,
    drafts: [draftOf(args)],
    floor: 'allow_below_min',
    claim: null,
  });
  const [transfer] = await mapTransferIds({ ledger, ids });
  return { transfer, created };
};

/** An account's floor and, when it has one, its balance. Minor units. */
export type AccountFloor = {
  key: string;
  /** `null` for an unbounded account, whose balance no gate reads. */
  balance: bigint | null;
  minBalance: bigint | null;
  frozen: boolean;
  scale: number;
};

/** A binding's ledger: its foreign key keeps the row. */
const ledgerRow = (args: {
  ledgerId: number;
  transaction?: Transaction;
}): Promise<LedgerRow> => {
  return ledgers.reload(
    { id: args.ledgerId },
    { transaction: args.transaction }
  );
};

type AccountRow = InstanceType<typeof db.LedgerAccount>;

const floorOf = (args: { row: AccountRow; scale: number }): AccountFloor => {
  const { row } = args;
  const bounded = row.minBalance !== null;
  return {
    key: row.key,
    balance: bounded ? BigInt(row.balance) : null,
    minBalance: bounded ? BigInt(row.minBalance as string) : null,
    frozen: row.status === 'frozen',
    scale: args.scale,
  };
};

/** The floor of the account `key` of the ledger with row id `ledgerId`. */
export const readAccountFloor = async (args: {
  ledgerId: number;
  key: string;
}): Promise<AccountFloor | null> => {
  const ledger = await ledgerRow({ ledgerId: args.ledgerId });
  const row = await db.LedgerAccount.findOne({
    where: { ledgerId: ledger.id, key: args.key },
  });
  return row && floorOf({ row, scale: ledger.scale });
};

/**
 * A charge already incurred, written in the caller's transaction so it
 * commits or rolls back with what it pays for. `cost` is a decimal of any
 * precision above zero, rounded up to the ledger's scale. Answers the
 * amount and the payer's floor after the charge.
 */
export const chargeWithinTransaction = async (
  args: Omit<DraftFields, 'amount'> & {
    ledgerId: number;
    cost: string;
    transaction: Transaction;
  }
): Promise<{
  created: boolean;
  amount: bigint;
  payer: AccountFloor;
}> => {
  const ledger = await ledgerRow(args);
  const amount = ceilLedgerDecimal({ value: args.cost, scale: ledger.scale });
  const { created } = await writeLedgerTransfers({
    ledger,
    drafts: [draftOf({ ...args, amount })],
    floor: 'allow_below_min',
    claim: null,
    within: args.transaction,
  });
  const row = await db.LedgerAccount.findOne({
    where: { ledgerId: ledger.id, key: args.from },
    transaction: args.transaction,
    rejectOnEmpty: true,
  });
  const payer = floorOf({ row, scale: ledger.scale });
  return { created, amount, payer };
};

/** `minor` as the ledger writes it, such as `"-2.50"`. */
export const formatFloorAmount = (args: {
  floor: AccountFloor;
  minor: bigint | null;
}): string | null => {
  return args.minor === null
    ? null
    : formatLedgerAmount({ minor: args.minor, scale: args.floor.scale });
};

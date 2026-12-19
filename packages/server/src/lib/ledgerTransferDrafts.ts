import { db } from '../db';
import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { idempotencyKeyReused } from './idempotencyClaim';
import { readAccountKey } from './ledgerAccounts';
import type { LedgerRow } from './ledgers';
import { stableDigest } from './stableDigest';

/**
 * `enforce` refuses a debit below the source's `min_balance`;
 * `allow_below_min` writes it anyway.
 */
export type FloorMode = 'enforce' | 'allow_below_min';

/** One transfer to write, its amount in minor units. */
export type TransferDraft = {
  from: string;
  to: string;
  amount: bigint;
  externalRef: string | null;
  description: string | null;
  metadata: Record<string, unknown> | null;
  reversesTransferId: number | null;
  floor: FloorMode;
  /** The caller's `allow_below_min_balance`, stored and compared on replay. */
  allowBelowMinBalance: boolean;
};

export type TransferClaim = { key: string; digest: string };

const draftDigest = (args: {
  draft: TransferDraft;
  amount: bigint;
}): string => {
  return stableDigest({
    from: args.draft.from,
    to: args.draft.to,
    amount: args.amount.toString(),
    description: args.draft.description,
    metadata: args.draft.metadata,
    reverses: args.draft.reversesTransferId,
    below_min: args.draft.allowBelowMinBalance,
  });
};

const rowDigest = (row: {
  fromAccount?: { key: string } | null;
  toAccount?: { key: string } | null;
  amount: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  reversesTransferId: number | null;
  allowBelowMinBalance: boolean;
}): string => {
  return stableDigest({
    from: row.fromAccount?.key,
    to: row.toAccount?.key,
    amount: BigInt(row.amount).toString(),
    description: row.description ?? null,
    metadata: row.metadata ?? null,
    reverses: row.reversesTransferId ?? null,
    below_min: row.allowBelowMinBalance,
  });
};

export const assertDrafts = (drafts: TransferDraft[]): void => {
  const refs = new Set<string>();
  for (const draft of drafts) {
    readAccountKey(draft.from);
    readAccountKey(draft.to);
    if (draft.amount <= 0n) {
      throw new DomainError(
        'VALIDATION_FAILED',
        'amount must be greater than zero.',
        { field: 'amount' }
      );
    }
    if (draft.from === draft.to) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `A transfer moves between two accounts; from and to are both '${draft.from}'.`,
        { field: 'to' }
      );
    }
    if (draft.externalRef === null) continue;
    if (refs.has(draft.externalRef)) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `external_ref '${draft.externalRef}' is named twice in one request.`,
        { field: 'external_ref' }
      );
    }
    refs.add(draft.externalRef);
  }
};

/** The transfers a key already wrote, in request order; `null` when unclaimed. */
export const claimedTransfers = async (args: {
  ledger: LedgerRow;
  claim: TransferClaim;
}): Promise<number[] | null> => {
  const rows = await db.LedgerTransfer.findAll({
    where: { ledgerId: args.ledger.id, idempotencyKey: args.claim.key },
    attributes: ['id', 'idempotencyDigest'],
    order: [['idempotencyPosition', 'ASC']],
  });
  if (rows.length === 0) return null;
  if (rows[0].idempotencyDigest !== args.claim.digest) {
    throw idempotencyKeyReused({
      idempotencyKey: args.claim.key,
      claimedBy: 'transfer',
    });
  }
  return rows.map((row) => {
    return row.id as number;
  });
};

/** The transfer already holding the draft's `external_ref`, when it is the same. */
export const sameExternalRef = async (args: {
  ledger: LedgerRow;
  draft: TransferDraft;
  transaction: Transaction;
}): Promise<number | null> => {
  const { draft } = args;
  if (draft.externalRef === null) return null;
  const existing = await db.LedgerTransfer.findOne({
    where: { ledgerId: args.ledger.id, externalRef: draft.externalRef },
    include: [
      { model: db.LedgerAccount, as: 'fromAccount', attributes: ['key'] },
      { model: db.LedgerAccount, as: 'toAccount', attributes: ['key'] },
    ],
    transaction: args.transaction,
  });
  if (!existing) return null;
  if (rowDigest(existing) !== draftDigest({ draft, amount: draft.amount })) {
    throw new DomainError(
      'LEDGER_EXTERNAL_REF_CONFLICT',
      `external_ref '${draft.externalRef}' already names transfer '${existing.publicId}' with other values.`,
      { external_ref: draft.externalRef, transfer_id: existing.publicId }
    );
  }
  return existing.id as number;
};

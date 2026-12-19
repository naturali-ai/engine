import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { parseTransferAmount } from './ledgerAmounts';
import type { LedgerRow } from './ledgers';
import {
  findTransferRow,
  type MappedLedgerTransfer,
  mapTransferIds,
  transferNotFound,
} from './ledgerTransferReads';
import {
  type FloorMode,
  type TransferClaim,
  type TransferDraft,
  writeLedgerTransfers,
} from './ledgerTransferWrite';
import { parseMetadataBag } from './metadataBag';
import { stableDigest } from './stableDigest';
import { isUniqueViolationOf } from './uniqueViolation';

/**
 * The transfers callers reach: a write keeps the source's floor unless its
 * request sets `allow_below_min_balance`, which the route authorizes.
 */

const log = createDebug('naturali-engine:ledgers');

const REVERSES_INDEX = 'ledger_transfers_reverses_transfer_id_unique';

/** The schema types each field; an empty string is the one value it admits. */
const readOptionalText = (args: {
  value: string | undefined;
  field: string;
}): string | null => {
  if (args.value === undefined) return null;
  if (args.value === '') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.field} must not be empty.`,
      {
        field: args.field,
      }
    );
  }
  return args.value;
};

/** A transfer as a request body carries it, typed by the request schema. */
export type TransferBody = {
  from: string;
  to: string;
  amount: string;
  external_ref?: string;
  description?: string;
  metadata?: unknown;
  allow_below_min_balance?: boolean;
};

/** The request's floor mode: the flag is the only way a caller crosses it. */
const floorOf = (body: { allow_below_min_balance?: boolean }): FloorMode => {
  return body.allow_below_min_balance === true ? 'allow_below_min' : 'enforce';
};

const readDraft = (args: {
  ledger: LedgerRow;
  body: TransferBody;
}): TransferDraft => {
  const { body } = args;
  return {
    from: body.from,
    to: body.to,
    amount: parseTransferAmount({
      value: body.amount,
      scale: args.ledger.scale,
    }),
    externalRef: readOptionalText({
      value: body.external_ref,
      field: 'external_ref',
    }),
    description: readOptionalText({
      value: body.description,
      field: 'description',
    }),
    metadata: parseMetadataBag(body.metadata ?? undefined) ?? null,
    reversesTransferId: null,
    floor: floorOf(body),
    allowBelowMinBalance: body.allow_below_min_balance === true,
  };
};

/** Every field a draft is written from, so a retry names the same request. */
const draftsDigest = (args: {
  kind: 'transfer' | 'batch' | 'reverse';
  drafts: TransferDraft[];
}): string => {
  return stableDigest({
    kind: args.kind,
    drafts: args.drafts.map((draft) => {
      return {
        from: draft.from,
        to: draft.to,
        amount: draft.amount.toString(),
        external_ref: draft.externalRef,
        description: draft.description,
        metadata: draft.metadata,
        reverses: draft.reversesTransferId,
        allow_below_min_balance: draft.allowBelowMinBalance,
      };
    }),
  });
};

const claimOf = (args: {
  key: string | undefined;
  kind: 'transfer' | 'batch' | 'reverse';
  drafts: TransferDraft[];
}): TransferClaim | null => {
  return args.key === undefined
    ? null
    : { key: args.key, digest: draftsDigest(args) };
};

const write = async (args: {
  ledger: LedgerRow;
  drafts: TransferDraft[];
  kind: 'transfer' | 'batch' | 'reverse';
  idempotencyKey?: string;
}): Promise<{ transfers: MappedLedgerTransfer[]; created: boolean }> => {
  const { ids, created } = await writeLedgerTransfers({
    ledger: args.ledger,
    drafts: args.drafts,
    claim: claimOf({ ...args, key: args.idempotencyKey }),
  });
  return {
    transfers: await mapTransferIds({ ledger: args.ledger, ids }),
    created,
  };
};

export const createLedgerTransfer = async (args: {
  ledger: LedgerRow;
  body: TransferBody;
  idempotencyKey?: string;
}): Promise<{ transfer: MappedLedgerTransfer; created: boolean }> => {
  const drafts = [readDraft(args)];
  log('createLedgerTransfer: ledger=%s', args.ledger.publicId);
  const { transfers, created } = await write({
    ...args,
    drafts,
    kind: 'transfer',
  });
  return { transfer: transfers[0], created };
};

export const createLedgerTransferBatch = async (args: {
  ledger: LedgerRow;
  transfers: TransferBody[];
  idempotencyKey?: string;
}): Promise<{ transfers: MappedLedgerTransfer[]; created: boolean }> => {
  const drafts = args.transfers.map((body) => {
    return readDraft({ ledger: args.ledger, body });
  });
  return write({ ...args, drafts, kind: 'batch' });
};

export type ReversalBody = Pick<
  TransferBody,
  'external_ref' | 'description' | 'metadata' | 'allow_below_min_balance'
>;

type TransferRowWithAccounts = NonNullable<
  Awaited<ReturnType<typeof findTransferRow>>
>;

const reversalDraft = (args: {
  original: TransferRowWithAccounts;
  body: ReversalBody;
}): TransferDraft => {
  const { original, body } = args;
  return {
    from: original.toAccount?.key ?? '',
    to: original.fromAccount?.key ?? '',
    amount: BigInt(original.amount),
    externalRef: readOptionalText({
      value: body.external_ref,
      field: 'external_ref',
    }),
    description: readOptionalText({
      value: body.description,
      field: 'description',
    }),
    metadata:
      parseMetadataBag(body.metadata ?? undefined) ?? original.metadata ?? null,
    reversesTransferId: original.id as number,
    floor: floorOf(body),
    allowBelowMinBalance: body.allow_below_min_balance === true,
  };
};

const reversalOf = async (args: {
  originalId: number;
  id: string;
}): Promise<DomainError | null> => {
  const reversal = await db.LedgerTransfer.findOne({
    where: { reversesTransferId: args.originalId },
    attributes: ['publicId'],
  });
  if (!reversal) return null;
  return new DomainError(
    'LEDGER_TRANSFER_ALREADY_REVERSED',
    `Transfer '${args.id}' is already reversed by '${reversal.publicId}'.`,
    { reversal_id: reversal.publicId }
  );
};

/**
 * The opposite transfer, naming the original in `reverses_transfer_id`. It
 * debits the original's destination, so its floor holds unless the request
 * sets `allow_below_min_balance`.
 */
export const reverseLedgerTransfer = async (args: {
  ledger: LedgerRow;
  id: string;
  body: ReversalBody;
  idempotencyKey?: string;
}): Promise<{ transfer: MappedLedgerTransfer; created: boolean }> => {
  const original = await findTransferRow(args);
  if (!original?.fromAccount || !original.toAccount) {
    throw transferNotFound(args.id);
  }
  const draft = reversalDraft({ original, body: args.body });
  const alreadyReversed = () => {
    return reversalOf({ originalId: original.id as number, id: args.id });
  };
  if (!args.idempotencyKey) {
    const refused = await alreadyReversed();
    if (refused) throw refused;
  }
  try {
    const { transfers, created } = await write({
      ...args,
      drafts: [draft],
      kind: 'reverse',
    });
    return { transfer: transfers[0], created };
  } catch (error) {
    if (!isUniqueViolationOf({ error, index: REVERSES_INDEX })) throw error;
    throw (await alreadyReversed()) ?? error;
  }
};

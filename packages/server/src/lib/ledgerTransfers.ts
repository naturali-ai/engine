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
  type TransferClaim,
  type TransferDraft,
  writeLedgerTransfers,
} from './ledgerTransferWrite';
import { parseMetadataBag } from './metadataBag';
import { isPlainObject } from './plainObject';
import { stableDigest } from './stableDigest';
import { isUniqueViolationOf } from './uniqueViolation';

/**
 * The transfers callers reach: every write here keeps the source's floor.
 * Writing below it is `lib/ledgerInternal.ts`'s alone.
 */

const log = createDebug('naturali-engine:ledgers');

/** The most transfers one batch writes. */
export const LEDGER_BATCH_MAX = 100;

const REVERSES_INDEX = 'ledger_transfers_reverses_transfer_id_unique';

const readOptionalText = (args: {
  value: unknown;
  field: string;
}): string | null => {
  if (args.value === undefined || args.value === null) return null;
  if (typeof args.value !== 'string' || args.value === '') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.field} must be a non-empty string.`,
      { field: args.field }
    );
  }
  return args.value;
};

const readAccountName = (args: { value: unknown; field: string }): string => {
  if (typeof args.value !== 'string') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.field} must be an account key.`,
      { field: args.field }
    );
  }
  return args.value;
};

/** A transfer as a request body carries it. */
export type TransferBody = {
  from?: unknown;
  to?: unknown;
  amount?: unknown;
  external_ref?: unknown;
  description?: unknown;
  metadata?: unknown;
};

const readDraft = (args: {
  ledger: LedgerRow;
  body: TransferBody;
}): TransferDraft => {
  const { body } = args;
  return {
    from: readAccountName({ value: body.from, field: 'from' }),
    to: readAccountName({ value: body.to, field: 'to' }),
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
    floor: 'enforce',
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

/** The keys a batch's sources are, for the caller to authorize each. */
export const batchSources = (transfers: unknown): string[] => {
  if (!Array.isArray(transfers)) return [];
  return transfers.flatMap((body: unknown) => {
    return isPlainObject(body) && typeof body.from === 'string'
      ? [body.from]
      : [];
  });
};

export const createLedgerTransferBatch = async (args: {
  ledger: LedgerRow;
  transfers: unknown;
  idempotencyKey?: string;
}): Promise<{ transfers: MappedLedgerTransfer[]; created: boolean }> => {
  if (
    !Array.isArray(args.transfers) ||
    args.transfers.length === 0 ||
    args.transfers.length > LEDGER_BATCH_MAX
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `transfers must be an array of 1 to ${LEDGER_BATCH_MAX} transfers.`,
      { field: 'transfers' }
    );
  }
  const drafts = args.transfers.map((body: unknown) => {
    return readDraft({
      ledger: args.ledger,
      body: isPlainObject(body) ? body : {},
    });
  });
  return write({ ...args, drafts, kind: 'batch' });
};

type TransferRowWithAccounts = NonNullable<
  Awaited<ReturnType<typeof findTransferRow>>
>;

const reversalDraft = (args: {
  original: TransferRowWithAccounts;
  body: Pick<TransferBody, 'external_ref' | 'description' | 'metadata'>;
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
 * debits the original's destination, so its floor holds as any debit's.
 */
export const reverseLedgerTransfer = async (args: {
  ledger: LedgerRow;
  id: string;
  body: Pick<TransferBody, 'external_ref' | 'description' | 'metadata'>;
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

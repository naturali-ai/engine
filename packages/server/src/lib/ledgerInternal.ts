import { ledgers } from './ledgers';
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
export const transferAllowingBelowMin = async (args: {
  ledgerId: string;
  from: string;
  to: string;
  /** Minor units, above zero. */
  amount: bigint;
  externalRef?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<{ transfer: MappedLedgerTransfer; created: boolean }> => {
  const draft: TransferDraft = {
    from: args.from,
    to: args.to,
    amount: args.amount,
    externalRef: args.externalRef ?? null,
    description: args.description ?? null,
    metadata: args.metadata ?? null,
    reversesTransferId: null,
  };
  const ledger = await ledgers.getByPublicId({ id: args.ledgerId });
  const { ids, created } = await writeLedgerTransfers({
    ledger,
    drafts: [draft],
    floor: 'allow_below_min',
    claim: null,
  });
  const [transfer] = await mapTransferIds({ ledger, ids });
  return { transfer, created };
};

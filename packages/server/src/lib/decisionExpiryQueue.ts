/**
 * The deadlines of decisions waiting on a person, as items of the internal
 * queue (`lib/queue`), due at `expires_at`. `decisionExpiryWorker.ts` runs
 * them; one whose decision settled first does nothing.
 */
import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import { currentCausationChain } from './eventCausation';
import { enqueue, type Queue } from './queue';

const log = createDebug('naturali-engine:decisions');

/** Repeated until it passes: a deadline is never given up. */
export const decisionExpiries = {
  name: 'decision_expiries',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/** Enqueues the expiry of a decision just written `pending` with a deadline. */
export const enqueueExpiry = async (args: {
  row: { publicId: string; status: string; expiresAt: Date | null };
  transaction: Transaction;
}): Promise<void> => {
  const { row, transaction } = args;
  if (row.status !== 'pending' || !row.expiresAt) return;
  log('enqueueExpiry: id=%s', row.publicId);
  await enqueue({
    queue: decisionExpiries,
    availableAt: row.expiresAt,
    transaction,
    payload: {
      decision_id: row.publicId,
      causation_chain: currentCausationChain(),
    },
  });
};

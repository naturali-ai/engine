/**
 * The firings accepted and not settled, as items of the internal queue
 * (`lib/queue`). The firing's row holds what it runs with; the item adds only
 * the caller's `tool_context`, sealed until the target starts.
 * `triggerFiringWorker.ts` runs them.
 */
import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import { onCommitted } from './eventBus';
import { enqueue, kickQueue, type Queue } from './queue';
import { sealToolContext } from './queuedSecrets';

const log = createDebug('naturali-engine:triggers');

export const triggerFirings = {
  name: 'trigger_firings',
  attempts: 3,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/** What names the firing, and nothing a caller sent. */
export const keptPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return { firing_id: payload.firing_id };
};

/** Enqueues the firing with the write of its row, and runs it once committed. */
export const enqueueFiring = async (args: {
  firingId: string;
  toolContext?: Record<string, string> | null;
  transaction: Transaction;
}): Promise<void> => {
  const { firingId, transaction } = args;
  log('enqueueFiring: id=%s', firingId);
  await enqueue({
    queue: triggerFirings,
    group: firingId,
    dedupeKey: firingId,
    payload: {
      firing_id: firingId,
      ...sealToolContext(args.toolContext ?? undefined),
    },
    transaction,
  });
  onCommitted({
    transaction,
    run: () => {
      kickQueue({ queue: triggerFirings });
    },
  });
};

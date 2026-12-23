// Side-effect imports registering what an expired decision resumes, so it
// resumes in every process that runs the queue.
import './orchestrationEngine';
import './sessionTurnWorker';
import './tasksApprovalGate';

import createDebug from 'debug';

import { decisionExpiries } from './decisionExpiryQueue';
import { announceDecision, decisions } from './decisionRecord';
import { expirePending } from './decisionWrites';
import { causationChainOf, runWithCausationChain } from './eventCausation';
import { doublingRetryDelayMs, type QueueItem, registerQueue } from './queue';

const log = createDebug('naturali-engine:decisions');

const expire = async (item: QueueItem): Promise<void> => {
  const id = String(item.payload.decision_id);
  const row = await decisions.findByPublicId({ id });
  if (!row?.expiresAt) return;
  const expired = await expirePending({
    where: { id: row.id },
    now: row.expiresAt,
  });
  // An attempt that died after the write left what waits on it unresumed.
  const unresumed = item.failures > 0 && row.status === 'expired';
  log('expire: id=%s expired=%s', id, expired);
  if (expired || unresumed) {
    await announceDecision({ decisionDbId: row.id as number });
  }
};

registerQueue({
  queue: decisionExpiries,
  handle: ({ item }) => {
    return runWithCausationChain({
      chain: causationChainOf(item.payload),
      fn: () => {
        return expire(item);
      },
    });
  },
  retryDelayMs: doublingRetryDelayMs,
  worker: {
    batch: () => {
      return 20;
    },
    // Short, so a lapsed approval resumes its work soon after `expires_at`.
    intervalMs: 5000,
    intervalEnv: 'DECISIONS_SCHEDULER_INTERVAL_MS',
  },
});

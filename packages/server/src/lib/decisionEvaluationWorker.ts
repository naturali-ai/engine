/**
 * What runs the queued evaluations (`decisionEvaluationQueue.ts`). One marks
 * its item started right before it asks its backend: interrupted before that,
 * it starts again; after it, it is not repeated and its decision is settled as
 * interrupted.
 */
import createDebug from 'debug';

import { evaluateDecision } from './decisionEvaluation';
import {
  decisionEvaluations,
  openEvaluation,
  startedPayload,
} from './decisionEvaluationQueue';
import { interruptDecision } from './decisionInterruption';
import {
  announceDecision,
  type DecisionRow,
  decisions,
} from './decisionRecord';
import { causationChainOf, runWithCausationChain } from './eventCausation';
import {
  doublingRetryDelayMs,
  type QueueItem,
  registerQueue,
  startEffect,
} from './queue';

const log = createDebug('naturali-engine:decisions');

const decisionOf = (item: QueueItem): Promise<DecisionRow | null> => {
  return decisions.findByPublicId({ id: String(item.payload.decision_id) });
};

const evaluate = async (item: QueueItem): Promise<void> => {
  const row = await decisionOf(item);
  if (!row) return;
  await evaluateDecision({
    ...(await openEvaluation(item.payload)),
    decisionDbId: row.id as number,
    proposedAction: row.proposedAction,
    onStart: () => {
      return startEffect({
        queue: decisionEvaluations,
        item,
        payload: startedPayload(item.payload),
      });
    },
  });
};

/** Settles a decision whose evaluation stopped, or resumes from a settled one. */
const giveUp = async ({ item }: { item: QueueItem }): Promise<void> => {
  const row = await decisionOf(item);
  if (!row) return;
  const interrupted = await interruptDecision({ row });
  log('giveUp: id=%s interrupted=%s', row.publicId, interrupted);
  if (!interrupted && row.status === 'cancelled') return;
  await announceDecision({ decisionDbId: row.id as number });
};

registerQueue({
  queue: decisionEvaluations,
  handle: ({ item }) => {
    return runWithCausationChain({
      chain: causationChainOf(item.payload),
      fn: () => {
        return evaluate(item);
      },
    });
  },
  onFailed: giveUp,
  failedPayload: startedPayload,
  retryDelayMs: doublingRetryDelayMs,
  worker: {
    batch: () => {
      return 20;
    },
    intervalMs: 1000,
    intervalEnv: 'DECISION_WORKER_INTERVAL_MS',
    disabledEnv: 'DECISION_WORKER_DISABLED',
  },
});

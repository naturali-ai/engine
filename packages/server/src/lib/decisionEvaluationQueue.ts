/**
 * The machine decisions no request waits for, as items of the internal queue
 * (`lib/queue`): what one is asked, sealed until its evaluation starts.
 * `decisionEvaluationWorker.ts` runs them.
 */
import createDebug from 'debug';

import { readWorkAuthority } from './actorAuthority';
import type { Transaction } from './dbTransaction';
import type { Escalation } from './deciderEscalation';
import type { DecisionRequest } from './decisionBackends';
import { currentCausationChain } from './eventCausation';
import { isPlainObject } from './plainObject';
import { enqueue, type Queue } from './queue';
import { openValue, sealValue } from './queuedSecrets';
import { storedAuthority } from './workAuthority';

const log = createDebug('naturali-engine:decisions');

export const decisionEvaluations = {
  name: 'decision_evaluations',
  attempts: 5,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

type Evaluation = {
  request: Omit<DecisionRequest, 'authority'>;
  escalation: Escalation | null;
};

const isEvaluation = (value: unknown): value is Evaluation => {
  return (
    isPlainObject(value) &&
    isPlainObject(value.request) &&
    isPlainObject(value.request.backend)
  );
};

/** Enqueues the evaluation in the transaction that writes its decision. */
export const enqueueEvaluation = async (args: {
  decisionId: string;
  request: DecisionRequest;
  escalation: Escalation | null;
  transaction: Transaction;
}): Promise<void> => {
  const { authority, ...request } = args.request;
  log('enqueueEvaluation: id=%s', args.decisionId);
  await enqueue({
    queue: decisionEvaluations,
    transaction: args.transaction,
    payload: {
      decision_id: args.decisionId,
      causation_chain: currentCausationChain(),
      // Content and credentials: at rest only encrypted, until it starts.
      evaluation: sealValue({ request, escalation: args.escalation }),
      authority: sealValue(
        await storedAuthority({ authority, projectId: request.projectId })
      ),
    },
  });
};

export const openEvaluation = async (
  payload: Record<string, unknown>
): Promise<{ request: DecisionRequest; escalation: Escalation | null }> => {
  const evaluation = openValue(payload.evaluation);
  if (!isEvaluation(evaluation)) {
    throw new Error('A queued decision stores an evaluation it cannot read.');
  }
  return {
    request: {
      ...evaluation.request,
      authority: await readWorkAuthority(openValue(payload.authority)),
    },
    escalation: evaluation.escalation,
  };
};

/** What an item keeps once its evaluation starts or it fails. */
export const startedPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return { decision_id: payload.decision_id };
};

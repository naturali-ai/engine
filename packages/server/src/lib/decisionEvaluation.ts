import createDebug from 'debug';

import { db } from '../db';
import type { DomainError } from '../errors';
import { checkAnswerEdits, type CheckedAnswers } from './approvalEdit';
import { escalatedOutcome, type Escalation } from './deciderEscalation';
import type { ProposedAction } from './decisionApprovals';
import {
  answerDecision,
  type DecisionOutcome,
  type DecisionRequest,
  failedOutcome,
  opaqueFailureOf,
} from './decisionBackends';
import {
  announceDecision,
  DECISION_LEASE_MS,
  UNSETTLED_STATUSES,
} from './decisionRecord';
import { settleUnsettled } from './decisionWrites';
import { isStepRefusal } from './stepRefusal';
import {
  resolveAgentTraceContentMode,
  resolveTraceContentModeForAgent,
} from './traceContentPolicy';

const log = createDebug('naturali-engine:decisions');

export const decisionLeaseExpiry = (): Date => {
  return new Date(Date.now() + DECISION_LEASE_MS);
};

/** Whether what the request holds may be written; zero retention allows none. */
export const retainsContent = async (
  request: DecisionRequest
): Promise<boolean> => {
  const { backend, projectId } = request;
  const mode =
    backend.type === 'agent'
      ? await resolveTraceContentModeForAgent({
          projectDbId: projectId,
          agentPublicId: backend.id,
        })
      : await resolveAgentTraceContentMode({
          agentDbId: null,
          projectDbId: projectId,
        });
  return mode !== 'none';
};

type EvaluationArgs = {
  decisionDbId: number;
  proposedAction: ProposedAction;
  request: DecisionRequest;
  escalation: Escalation | null;
  /** Awaited right before the backend is billed; a throw settles nothing. */
  onStart?: () => Promise<void>;
};

type Evaluated = {
  outcome: DecisionOutcome<CheckedAnswers>;
  /** The step refusal behind a failed outcome. */
  refusal: DomainError | null;
};

const evaluated = async (args: EvaluationArgs): Promise<Evaluated> => {
  const { request } = args;
  let notStarted: { error: unknown } | undefined;
  try {
    const answered = await answerDecision({
      request,
      onStart: async () => {
        try {
          await args.onStart?.();
        } catch (error) {
          notStarted = { error };
          throw error;
        }
      },
    });
    if (answered.status !== 'completed') {
      return { outcome: answered, refusal: null };
    }
    const answers = await checkAnswerEdits({
      answers: answered.answers,
      proposedAction: args.proposedAction,
      projectId: request.projectId,
    });
    return { outcome: { ...answered, answers }, refusal: null };
  } catch (error) {
    if (notStarted) throw notStarted.error;
    return {
      outcome: failedOutcome({ error, opaque: opaqueFailureOf(request) }),
      refusal: isStepRefusal(error) ? error : null,
    };
  }
};

/**
 * Runs the backend and settles the decision, unless it settled already (a
 * caller cancelled it). A failure after admission is recorded on the decision,
 * since a background caller has no request left to receive it. Answers the step
 * refusal it failed on, for work that waits; an escalated one waits on a person.
 */
export const evaluateDecision = async (
  args: EvaluationArgs
): Promise<DomainError | null> => {
  const { decisionDbId, escalation } = args;
  log('evaluateDecision: id=%d', decisionDbId);
  const [open] = await db.Decision.update(
    { status: 'running', leaseExpiresAt: decisionLeaseExpiry() },
    { where: { id: decisionDbId, status: UNSETTLED_STATUSES } }
  );
  if (open === 0) return null;

  const { outcome, refusal } = await evaluated(args);
  const written = await settleUnsettled({
    decisionDbId,
    write: escalation
      ? escalatedOutcome({ outcome, escalation })
      : outcome.status === 'completed'
        ? { status: 'completed', outcome }
        : { status: 'failed', error: outcome.error },
  });
  if (written) await announceDecision({ decisionDbId });
  return escalation ? null : refusal;
};

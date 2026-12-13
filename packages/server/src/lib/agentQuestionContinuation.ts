import createDebug from 'debug';

import { fireAgentContinuation } from './agentContinuation';
import {
  type ContinuedWork,
  recordChainExpiry,
  reportsExpiryToAgent,
  resolveContinuationAuthority,
} from './agentDecisionContinuation';
import { approvalQuestionOf } from './approvalQuestion';
import { outliveCaller } from './callerSignal';
import { answersByName } from './deciderQuestions';
import {
  type DecisionRow,
  registerDecisionSettledHandler,
} from './decisionRecord';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:decisions');

/** What the asking agent reads back: the answers, or that nobody answered. */
const outcomeOf = (row: DecisionRow): Record<string, unknown> => {
  return row.status === 'expired'
    ? { status: 'expired', decision_id: row.publicId }
    : {
        status: 'completed',
        decision_id: row.publicId,
        answers_by_name: answersByName(row.answers),
      };
};

const fireQuestionContinuation = async (args: {
  row: DecisionRow;
  work: ContinuedWork;
  sessionId: string | null;
  toolContext?: Record<string, string>;
}): Promise<void> => {
  const { row, work } = args;
  if (!work.agentId) return;
  if (
    row.status === 'expired' &&
    !(await reportsExpiryToAgent({
      item: work,
      projectInternalId: row.projectId,
    }))
  ) {
    log('fireQuestionContinuation: expiry is terminal id=%s', row.publicId);
    await recordChainExpiry(work);
    return;
  }
  log('fireQuestionContinuation: id=%s status=%s', row.publicId, row.status);
  await fireAgentContinuation({
    agentPublicId: work.agentId,
    projectInternalId: row.projectId,
    sessionPublicId: args.sessionId,
    initiatorGenerationId: work.generationId,
    message: `The decision ${row.publicId} you asked a person has settled. Result: ${JSON.stringify(outcomeOf(row))}`,
    authority: await resolveContinuationAuthority({ item: work }),
    toolContext: args.toolContext,
  });
};

/**
 * The continuation runs after the answer has settled, so it never rejects: a
 * failure (the agent since deleted) is logged, never thrown into the answer.
 */
const continueAskingAgent = async (
  args: Parameters<typeof fireQuestionContinuation>[0]
): Promise<void> => {
  try {
    await fireQuestionContinuation(args);
  } catch (error) {
    log(
      'continueAskingAgent failed id=%s %o',
      args.row.publicId,
      loggableError(error)
    );
  }
};

/**
 * Continues the agent whose turn asked a person a decision. A held call's
 * approval is resumed by `agentToolApprovalContinuation.ts` instead.
 */
registerDecisionSettledHandler(async ({ row, toolContext }) => {
  if (row.sourceType !== 'generation' || !row.sourceId) return;
  if (approvalQuestionOf(row.questions)) return;
  if (row.status !== 'completed' && row.status !== 'expired') return;
  const work: ContinuedWork = {
    id: row.publicId,
    generationId: row.sourceId,
    agentId: row.sourceAgentId,
  };
  outliveCaller(() => {
    void continueAskingAgent({
      row,
      work,
      sessionId: row.sourceSessionId,
      toolContext,
    });
  });
});

import type { AgentNotice } from './agentNotice';
import { answersByName } from './deciderQuestions';
import type { DecisionRow } from './decisionRecord';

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

/**
 * What the agent whose turn asked a person a decision is told once it settles.
 * A held call's approval is told by `agentToolApprovalContinuation.ts` instead.
 */
export const settledQuestionNotice = (row: DecisionRow): AgentNotice => {
  const result = outcomeOf(row);
  return {
    text: `The decision ${row.publicId} you asked a person has settled. Result: ${JSON.stringify(result)}`,
    outcome: { decisionId: row.publicId, editedArguments: null, result },
  };
};

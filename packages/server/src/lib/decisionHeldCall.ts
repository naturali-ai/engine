import { DomainError } from '../errors';
import {
  type DeciderQuestions,
  isApprovalQuestionSet,
} from './deciderQuestions';

/** The call a guardrail holds on a decider's approval, stored on its decision. */
export type HeldCallColumns = {
  proposedAction: { toolId: string; action?: string; arguments: object };
  reasoning: string | null;
  evidence: object | null;
  predictedImpact: string | null;
  policyVersion: string | null;
  sourceType: 'generation' | 'orchestration_run';
  sourceId: string;
  sourceNode: string | null;
  sourceAgentId: string | null;
  sourceSessionId: string | null;
  chain: object;
};

/**
 * An approval decider decides only a call a guardrail holds, and a held call
 * only an approval decider decides.
 */
export const assertQuestionsFitCall = (args: {
  deciderId: string;
  questions: DeciderQuestions;
  held: HeldCallColumns | undefined;
}): void => {
  const approval = isApprovalQuestionSet(args.questions);
  if (approval === Boolean(args.held)) return;
  throw new DomainError(
    'VALIDATION_FAILED',
    approval
      ? `Decider '${args.deciderId}' asks an approval question, which only a guardrail's held call opens.`
      : `Decider '${args.deciderId}' must ask one approval question and no other to decide a held call.`,
    { decider_id: args.deciderId }
  );
};

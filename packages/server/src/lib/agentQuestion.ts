import { isPlainObject } from './plainObject';
import { markedToolResult } from './toolCallOutcome';

/** The builtin actions an agent asks a decision with. */
const ASKING_ACTIONS: ReadonlySet<string> = new Set([
  'create-decision',
  'create-inline-decision',
]);

/**
 * The tool result of a builtin call asking a decision: one left to a person
 * for this generation answers `pending_decision`, as a held call does, since
 * its answer arrives as a continuation. Any other answer is the decision.
 */
export const askedDecisionAnswer = (args: {
  action: string;
  answer: unknown;
}): unknown => {
  const { answer } = args;
  if (!ASKING_ACTIONS.has(args.action) || !isPlainObject(answer)) {
    return answer;
  }
  const source = answer.source;
  if (
    answer.status !== 'pending' ||
    !isPlainObject(source) ||
    source.type !== 'generation'
  ) {
    return answer;
  }
  return markedToolResult({
    result: {
      status: 'pending_decision',
      decision_id: answer.id,
      expires_at: answer.expires_at ?? null,
    },
    status: 'pending_decision',
  });
};

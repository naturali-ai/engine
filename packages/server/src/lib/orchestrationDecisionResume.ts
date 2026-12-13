import { db } from '../db';
import { approvalAnswerOf, approvalQuestionOf } from './approvalQuestion';
import { answersByName } from './deciderQuestions';
import type { DecisionRow } from './decisionRecord';
import { isPlainObject } from './plainObject';

/**
 * How a run parked on a decision resumes from it: the node's output, its
 * branch label and, for a guarded `tool` node, the arguments to run with.
 */

export type DecisionResumption = {
  resumedNodeId: string | undefined;
  nodeOutput: Record<string, unknown>;
  decisionLabel: 'approved' | 'rejected' | 'expired' | undefined;
  decisionId: string;
  approvedArguments: Record<string, unknown> | null;
};

/** `approved` / `rejected` for an approval, `expired` for any expiry. */
const labelOf = (row: DecisionRow): DecisionResumption['decisionLabel'] => {
  if (row.status === 'expired') return 'expired';
  if (approvalQuestionOf(row.questions) === null) return undefined;
  return approvalAnswerOf(row.answers)?.approved ? 'approved' : 'rejected';
};

/** The person's edit when they made one, else the frozen proposal. */
const approvedArgumentsOf = (
  row: DecisionRow
): Record<string, unknown> | null => {
  const edited = approvalAnswerOf(row.answers)?.arguments;
  if (isPlainObject(edited)) return edited;
  const proposed: unknown = row.proposedAction?.arguments;
  return isPlainObject(proposed) ? proposed : null;
};

export const decisionResumption = (row: DecisionRow): DecisionResumption => {
  return {
    resumedNodeId: row.sourceNode ?? undefined,
    nodeOutput: answersByName(row.answers) ?? {},
    decisionLabel: labelOf(row),
    decisionId: row.publicId,
    approvedArguments: approvedArgumentsOf(row),
  };
};

/** The decision id a parked run's `required_action` waits on. */
export const awaitedDecisionId = (run: {
  requiredAction: object | null;
}): string | null => {
  const action: unknown = run.requiredAction;
  if (!isPlainObject(action) || action.type !== 'decision') return null;
  return typeof action.decisionId === 'string' ? action.decisionId : null;
};

/**
 * The decision a run is parked on: settled, with what it resumes the run
 * with, or still pending. `null` when the run waits on no decision.
 */
export const decisionParkOf = async (args: {
  run: { requiredAction: object | null };
}): Promise<
  { settled: true; resumption: DecisionResumption } | { settled: false } | null
> => {
  const decisionId = awaitedDecisionId(args.run);
  if (!decisionId) return null;
  const row = (await db.Decision.findOne({
    where: { publicId: decisionId },
    include: [{ model: db.Project, as: 'project' }],
  })) as DecisionRow | null;
  // A chained decision that failed settles the run as a refusal.
  const failedInChain = row?.status === 'failed' && row.chain !== null;
  if (
    row?.status === 'completed' ||
    row?.status === 'expired' ||
    failedInChain
  ) {
    return { settled: true, resumption: decisionResumption(row) };
  }
  return { settled: false };
};

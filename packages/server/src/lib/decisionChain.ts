import { approvalAnswerOf } from './approvalQuestion';
import { isPlainObject } from './plainObject';

/**
 * The decisions a guardrail-held call needs, one per distinct `decider_id`
 * (the guardrails naming none share one), asked one at a time: a machine's
 * first, a person's last. A decision stores the steps still to ask after it
 * and who asks them: the gate, while it waits inline on a machine's answer,
 * or the decision's own settlement, once the call is held.
 */

export type ChainStep = {
  deciderId: string | null;
  answeredBy: 'machine' | 'person';
  expiresInSeconds: number;
  policyVersion: string | null;
};

export type DecisionChain = {
  steps: ChainStep[];
  drivenBy: 'gate' | 'settlement';
};

const isStep = (value: unknown): value is ChainStep => {
  return (
    isPlainObject(value) &&
    (value.deciderId === null || typeof value.deciderId === 'string') &&
    (value.answeredBy === 'machine' || value.answeredBy === 'person') &&
    typeof value.expiresInSeconds === 'number' &&
    (value.policyVersion === null || typeof value.policyVersion === 'string')
  );
};

/** The chain a decision row stores; a malformed one throws, never reads as none. */
export const decisionChainOf = (row: {
  chain: object | null;
}): DecisionChain | null => {
  const { chain } = row;
  if (chain === null) return null;
  if (
    isPlainObject(chain) &&
    (chain.drivenBy === 'gate' || chain.drivenBy === 'settlement') &&
    Array.isArray(chain.steps) &&
    chain.steps.every(isStep)
  ) {
    return { steps: chain.steps, drivenBy: chain.drivenBy };
  }
  throw new Error('A decision stores a chain it cannot read.');
};

/**
 * What a decision's settlement does with the work it holds: nothing while the
 * gate waits on it, ask the next step when it approves and steps remain, else
 * resume the work.
 */
export const chainSettlementOf = (row: {
  chain: object | null;
  status: string;
  answers: object | null;
}): 'gate' | 'advance' | 'resume' => {
  const chain = decisionChainOf(row);
  if (!chain) return 'resume';
  if (chain.drivenBy === 'gate') return 'gate';
  const approved =
    row.status === 'completed' && approvalAnswerOf(row.answers)?.approved;
  return approved && chain.steps.length > 0 ? 'advance' : 'resume';
};

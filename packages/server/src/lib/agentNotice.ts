import { isPlainObject } from './plainObject';
import { openValue, sealValue } from './queuedSecrets';

/** What a settled decision gives back to the call that waits on it. */
export type DecisionOutcome = {
  decisionId: string;
  /** What ran in place of the arguments the agent proposed; null when they did. */
  editedArguments: Record<string, unknown> | null;
  result: Record<string, unknown>;
};

/** What a settled generation gives back to the call that started it. */
export type GenerationOutcome = {
  generationId: string;
  result: Record<string, unknown>;
};

export type CallOutcome = DecisionOutcome | GenerationOutcome;

/**
 * What the engine tells an agent to continue it. `text` is what a reader of
 * the conversation sees; the model reads `outcome`, as the result of its call.
 */
export type AgentNotice = { text: string; outcome: CallOutcome };

/** A notice as a queue item stores it: it may carry a tool's output. */
export type SealedNotice = { message: string; outcome: string };

export const sealNotice = (notice: AgentNotice): SealedNotice => {
  return {
    message: sealValue(notice.text),
    outcome: sealValue(notice.outcome),
  };
};

const readOutcome = (value: unknown): CallOutcome => {
  if (isPlainObject(value) && isPlainObject(value.result)) {
    const { decisionId, generationId, editedArguments, result } = value;
    if (typeof decisionId === 'string') {
      return {
        decisionId,
        editedArguments: isPlainObject(editedArguments)
          ? editedArguments
          : null,
        result,
      };
    }
    if (typeof generationId === 'string') return { generationId, result };
  }
  throw new Error('A stored notice names no call it settles.');
};

export const openNotice = (sealed: {
  message?: unknown;
  outcome?: unknown;
}): AgentNotice => {
  const text = sealed.message === undefined ? null : openValue(sealed.message);
  return {
    text: String(text),
    outcome: readOutcome(
      sealed.outcome === undefined ? null : openValue(sealed.outcome)
    ),
  };
};

/** The key a decision's notice is stored under, once in its conversation. */
export const decisionNoticeKey = (decisionId: string): string => {
  return `continuation:${decisionId}`;
};

import { isPlainObject } from './plainObject';
import { openValue, sealValue } from './queuedSecrets';

/** What a settled decision gives back to the call that waits on it. */
export type CallOutcome = {
  decisionId: string;
  /** What ran in place of the arguments the agent proposed; null when they did. */
  editedArguments: Record<string, unknown> | null;
  result: Record<string, unknown>;
};

/**
 * What the engine tells an agent to continue it. `text` is what a reader of
 * the conversation sees; the model reads `outcome`, as the result of its call.
 */
export type AgentNotice = {
  text: string;
  /** Null when the notice settles no decision. */
  outcome: CallOutcome | null;
};

/** A notice as a queue item stores it: it may carry a tool's output. */
export type SealedNotice = { message: string; outcome?: string };

export const sealNotice = (notice: AgentNotice): SealedNotice => {
  return {
    message: sealValue(notice.text),
    ...(notice.outcome ? { outcome: sealValue(notice.outcome) } : {}),
  };
};

const readOutcome = (value: unknown): CallOutcome | null => {
  if (!isPlainObject(value) || typeof value.decisionId !== 'string') {
    return null;
  }
  const { decisionId, editedArguments, result } = value;
  if (!isPlainObject(result)) return null;
  return {
    decisionId,
    editedArguments: isPlainObject(editedArguments) ? editedArguments : null,
    result,
  };
};

export const openNotice = (sealed: {
  message?: unknown;
  outcome?: unknown;
}): AgentNotice => {
  return {
    text: String(openValue(sealed.message)),
    outcome:
      sealed.outcome === undefined
        ? null
        : readOutcome(openValue(sealed.outcome)),
  };
};

/** The key a decision's notice is stored under, once in its conversation. */
export const decisionNoticeKey = (decisionId: string): string => {
  return `continuation:${decisionId}`;
};

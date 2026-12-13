/**
 * What a chain does when a held tool call expires unanswered.
 *
 * Terminating is the default because the expiry is *already* fully recorded
 * without a turn: the decision reads `expired`, `decisions.expired` is
 * emitted to webhooks, and the exceptions listener files `decision_expired`.
 * A continuation adds no record — it only tells the agent, which is worth
 * paying for solely when the agent acts on staleness. An expiry nobody watched
 * is also where a chain grows with nobody reading the result: the reaction turn
 * proposes more calls, the gate holds them, they expire, and it continues.
 *
 * `react` restores that continuation for an agent that genuinely handles the
 * news — retry differently, notify through an ungated tool. It runs under the
 * agent's own `tool_choice`, so an agent that forces one reaches its declared
 * `has_tool_call` exit or spends the turn's steps; nothing rewrites the choice for
 * it (`assertForcedToolChoiceCanStop`).
 */
import { DomainError } from '../errors';

export const ON_DECISION_EXPIRY_VALUES = ['terminate', 'react'] as const;

/**
 * Rejects a value outside the vocabulary on write, so a typo cannot read as the
 * safe default at resume time. `null`/absent inherits the default rather than
 * being a third mode.
 */
const KNOWN_VALUES: ReadonlySet<string> = new Set(ON_DECISION_EXPIRY_VALUES);

export const assertValidOnDecisionExpiry = (value: unknown): void => {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string' || !KNOWN_VALUES.has(value)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `on_decision_expiry must be one of: ${ON_DECISION_EXPIRY_VALUES.join(', ')}.`,
      { on_decision_expiry: value }
    );
  }
};

/**
 * Whether an expired decision should spawn the continuation that reports it.
 * Only the explicit opt-in does; anything else, including a row without the
 * field, terminates.
 */
export const reactsToExpiredDecision = (value: unknown): boolean => {
  return value === 'react';
};

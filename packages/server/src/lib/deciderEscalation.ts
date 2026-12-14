import { DomainError } from '../errors';
import type { CheckedAnswers } from './approvalEdit';
import type { WireAnswerer } from './deciderAnswerer';
import { answersByName, type DecisionAnswer } from './deciderQuestions';
import type { DecisionOutcome } from './decisionBackends';
import { evaluateLogic, isLogic, logicProblem } from './jsonLogicMapping';
import { isPlainObject } from './plainObject';
import { type StoredError, toStoredError } from './storedError';

/**
 * A machine-answered decider's hand-over to a person: `when` reads the
 * machine's answers, and a decision it holds for waits `expires_in` seconds
 * for a person's answer, or with no deadline when `expires_in` is null.
 */

export type DeciderEscalation = { when: object; expires_in: number | null };

/** Bounds of every `expires_in`, a decision's or an escalation's. */
export const EXPIRES_IN_MIN = 60;
export const EXPIRES_IN_MAX = 30 * 24 * 60 * 60;
export const EXPIRES_IN_DEFAULT = 24 * 60 * 60;

/** Reads an `expires_in`, defaulted when absent. */
export const parseExpiresIn = (args: {
  value: unknown;
  path: string;
}): number => {
  const { value } = args;
  if (value === undefined) return EXPIRES_IN_DEFAULT;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < EXPIRES_IN_MIN ||
    value > EXPIRES_IN_MAX
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.path} must be an integer number of seconds in ${EXPIRES_IN_MIN}–${EXPIRES_IN_MAX}.`
    );
  }
  return value;
};

/**
 * Reads how long a person has to answer: `null` sets no deadline, so the
 * decision never expires; otherwise as {@link parseExpiresIn}.
 */
export const parsePersonExpiresIn = (args: {
  value: unknown;
  path: string;
}): number | null => {
  return args.value === null ? null : parseExpiresIn(args);
};

/**
 * Reads `escalation`, or null for none. Refused for a person answerer, who has
 * no one to hand over to.
 */
export const parseDeciderEscalation = (args: {
  escalation: unknown;
  answererType: string;
}): DeciderEscalation | null => {
  const { escalation } = args;
  if (escalation === undefined || escalation === null) return null;
  if (args.answererType === 'person') {
    throw new DomainError(
      'VALIDATION_FAILED',
      'escalation hands a machine answer to a person; a person answerer takes none.'
    );
  }
  if (!isPlainObject(escalation)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'escalation must be an object: { when, expires_in }.'
    );
  }
  const { when } = escalation;
  if (!isLogic(when)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'escalation.when must be a JSON Logic expression.'
    );
  }
  const problem = logicProblem(when);
  if (problem) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `escalation.when does not compile: ${problem}`
    );
  }
  return {
    when: when as object,
    expires_in: parsePersonExpiresIn({
      value: escalation.expires_in,
      path: 'escalation.expires_in',
    }),
  };
};

/** An escalation as stored, or null; written only through the parser above. */
export const storedEscalation = (value: unknown): DeciderEscalation | null => {
  if (!isPlainObject(value) || !isPlainObject(value.when)) return null;
  const expiresIn = value.expires_in;
  return {
    when: value.when,
    expires_in:
      typeof expiresIn === 'number' || expiresIn === null
        ? expiresIn
        : EXPIRES_IN_DEFAULT,
  };
};

/** JSON Logic truthiness: an empty array is false. */
const truthy = (value: unknown): boolean => {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
};

/**
 * Whether the machine's answers hand the decision to a person: `when` holds,
 * or cannot be evaluated, which escalates with the evaluation's error.
 */
export const escalationVerdict = (args: {
  when: object;
  answers: DecisionAnswer[];
}): { escalate: boolean; error: StoredError | null } => {
  try {
    const held = evaluateLogic(args.when, {
      answers: args.answers,
      answers_by_name: answersByName(args.answers),
    });
    return { escalate: truthy(held), error: null };
  } catch (error) {
    return {
      escalate: true,
      error: toStoredError({
        error,
        opaque: {
          code: 'EXPRESSION_FAILED',
          message: 'escalation.when could not be evaluated.',
        },
        label: 'decision escalation',
      }),
    };
  }
};

export type Escalation = {
  when: object;
  expiresIn: number | null;
  answerer: WireAnswerer;
};

/** The machine's answer, or the hand-over to a person it escalates to. */
export const escalatedOutcome = (args: {
  outcome: DecisionOutcome<CheckedAnswers>;
  escalation: Escalation;
}) => {
  const { outcome, escalation } = args;
  if (outcome.status === 'completed') {
    const verdict = escalationVerdict({
      when: escalation.when,
      answers: outcome.answers,
    });
    if (!verdict.escalate) {
      return { status: 'completed' as const, outcome };
    }
    return {
      status: 'pending' as const,
      expiresInSeconds: escalation.expiresIn,
      escalatedFrom: {
        answerer: escalation.answerer,
        answers: outcome.answers,
        error: verdict.error,
        generation_id: outcome.generationId,
      },
    };
  }
  return {
    status: 'pending' as const,
    expiresInSeconds: escalation.expiresIn,
    escalatedFrom: {
      answerer: escalation.answerer,
      answers: null,
      error: outcome.error,
      generation_id: null,
    },
  };
};

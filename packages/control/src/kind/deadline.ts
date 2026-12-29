import { checkExpression, type PathShape } from '../expr/check';
import { ExpressionError } from '../expr/error';
import { evaluate } from '../expr/evaluate';
import { addedSeconds } from '../expr/reads';
import type { JsonObject, JsonValue } from '../json';
import { shapeOf } from '../schema';
import { DELAY, isDelay, isTimeout, MAX_SECONDS } from '../time';
import { expressionsOf } from './expressions';
import { deadlinesOf } from './machine';
import type { Kind } from './types';

type DeadlineProblem = { code: 'bad_deadline'; at: string; message: string };

type Delay = {
  at: string;
  expression: JsonValue;
  message: string;
  /** What the value may be; `undefined` when it has none. */
  accepts: (value: JsonValue | undefined) => boolean;
};

/** One that could not be counted would never end what it is of. */
const countedOf = (kind: Kind): Delay[] => {
  return deadlinesOf(kind).map((deadline) => {
    return {
      ...deadline,
      message: `is a whole number of seconds, from 1 to ${MAX_SECONDS}`,
      accepts: isTimeout,
    };
  });
};

/** The seconds of a deadline, of a kind and a config already validated. */
export const secondsOf = (
  expression: JsonValue,
  config: JsonObject
): number => {
  const seconds = evaluate({ expression, scope: { config } });
  if (isTimeout(seconds)) return seconds;
  throw new RangeError('the config was not validated');
};

/**
 * A rule may test for what the config lacks before it adds, so there no value is
 * no problem. A constant has nothing to lack.
 */
const additionsOf = (kind: Kind, isConstant: boolean): Delay[] => {
  return expressionsOf(kind)
    .flatMap(addedSeconds)
    .map((added) => {
      return {
        ...added,
        message: `is ${DELAY}`,
        accepts: (value) => {
          const isAbsent = value === undefined || value === null;
          return isAbsent ? !isConstant : isDelay(value);
        },
      };
    });
};

/**
 * Every delay whose value is known from this scope and is out of its limits. A
 * deadline reads the config alone, so with one every deadline is known.
 */
export const deadlineProblems = (args: {
  kind: Kind;
  scope: { config?: JsonObject };
}): DeadlineProblem[] => {
  const { kind, scope } = args;
  const roots: Record<string, PathShape> = scope.config
    ? { config: shapeOf(kind.config) }
    : {};
  const valueOf = (expression: JsonValue): JsonValue | undefined => {
    try {
      return evaluate({ expression, scope });
    } catch (error) {
      if (!(error instanceof ExpressionError)) throw error;
      return error.reason === 'not_finite' ? Infinity : undefined;
    }
  };
  return [...countedOf(kind), ...additionsOf(kind, !scope.config)].flatMap(
    ({ at, expression, message, accepts }) => {
      const isKnown =
        checkExpression({ expression, roots }).problems.length === 0;
      if (!isKnown || accepts(valueOf(expression))) return [];
      return [{ code: 'bad_deadline' as const, at, message }];
    }
  );
};

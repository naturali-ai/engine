import { checkExpression, type PathShape } from '../expr/check';
import { ExpressionError } from '../expr/error';
import { evaluate } from '../expr/evaluate';
import { addedSeconds } from '../expr/reads';
import type { JsonObject, JsonValue } from '../json';
import { shapeOf } from '../schema';
import { DELAY, isDelay, MAX_SECONDS } from '../time';
import { expressionsOf } from './expressions';
import type { Kind } from './types';

type DeadlineProblem = { code: 'bad_deadline'; at: string; message: string };

type Delay = {
  at: string;
  expression: JsonValue;
  message: string;
  /** What the value may be; `undefined` when it has none. */
  accepts: (value: JsonValue | undefined) => boolean;
};

/** One that could not be counted would never end its state. */
const timeoutsOf = (kind: Kind): Delay[] => {
  return Object.entries(kind.machine.states).flatMap(([name, { timeout }]) => {
    if (!timeout) return [];
    return [
      {
        at: `/machine/states/${name}/timeout/after`,
        expression: timeout.after,
        message: `is a whole number of seconds, from 1 to ${MAX_SECONDS}`,
        accepts: (value) => {
          return isDelay(value) && value >= 1;
        },
      },
    ];
  });
};

/** A rule may test for a missing value before it adds, so none is no problem. */
const additionsOf = (kind: Kind): Delay[] => {
  return expressionsOf(kind)
    .flatMap(addedSeconds)
    .map((added) => {
      return {
        ...added,
        message: `is ${DELAY}`,
        accepts: (value) => {
          return value === undefined || value === null || isDelay(value);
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
      // What fails with nothing to read is no missing value: it always fails.
      const isMissing = error.reason !== 'not_finite' && scope.config;
      return isMissing ? undefined : Infinity;
    }
  };
  return [...timeoutsOf(kind), ...additionsOf(kind)].flatMap(
    ({ at, expression, message, accepts }) => {
      const isKnown =
        checkExpression({ expression, roots }).problems.length === 0;
      if (!isKnown || accepts(valueOf(expression))) return [];
      return [{ code: 'bad_deadline' as const, at, message }];
    }
  );
};

import { checkExpression, type PathShape } from '../expr/check';
import { ExpressionError } from '../expr/error';
import { evaluate } from '../expr/evaluate';
import type { JsonObject } from '../json';
import { shapeOf } from '../schema';
import { type Kind, MAX_SECONDS } from './types';

type DeadlineProblem = { code: 'bad_deadline'; at: string; message: string };

/**
 * Every deadline whose value is known from this scope and is no delay. One that
 * could not be counted would never end its state. A deadline reads the config
 * alone, so with one every deadline is known.
 */
export const deadlineProblems = (args: {
  kind: Kind;
  scope: { config?: JsonObject };
}): DeadlineProblem[] => {
  const { kind, scope } = args;
  const roots: Record<string, PathShape> = scope.config
    ? { config: shapeOf(kind.config) }
    : {};
  const isDelay = (
    expression: Parameters<typeof evaluate>[0]['expression']
  ) => {
    try {
      const value = evaluate({ expression, scope });
      return (
        Number.isInteger(value) &&
        Number(value) >= 1 &&
        Number(value) <= MAX_SECONDS
      );
    } catch (error) {
      if (!(error instanceof ExpressionError)) throw error;
      return false;
    }
  };
  return Object.entries(kind.machine.states).flatMap(([name, { timeout }]) => {
    if (!timeout) return [];
    const expression = timeout.after;
    const isKnown =
      checkExpression({ expression, roots }).problems.length === 0;
    if (!isKnown || isDelay(expression)) return [];
    return [
      {
        code: 'bad_deadline' as const,
        at: `/machine/states/${name}/timeout/after`,
        message: `is a whole number of seconds, from 1 to ${MAX_SECONDS}`,
      },
    ];
  });
};

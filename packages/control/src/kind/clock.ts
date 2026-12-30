import { comparedWithNow, isNow } from '../expr/reads';
import type { JsonValue } from '../json';
import { CLOCK, conditionsOf, expressionsIn, handlerIn } from './machine';
import type { KindProblem } from './problem';
import type { Kind } from './types';

type Read = { at: string; expression: JsonValue };

/**
 * All that may change what the clock decides in a state, or what it remembers.
 * An action or its `until` that fails is apart, in `clockActions`: any other is
 * decided the first time its row is true.
 */
export const clockReads = (args: { kind: Kind; state: string }): Read[] => {
  const { kind, state } = args;
  const placed = handlerIn({ kind, state, event: CLOCK });
  if (!placed) return [];
  return [
    ...conditionsOf(
      `/machine/states/${state}/confirm`,
      kind.machine.states[state].confirm
    ),
    ...expressionsIn(placed).filter(({ part, expression }) => {
      // `now` changes the memory, and a change wakes the supervision by itself.
      if (part === 'action' || part === 'until') return false;
      return !(part === 'set' && isNow(expression));
    }),
  ];
};

/** Where the action of a row fails, time may mend it. */
export const clockActions = (args: {
  kind: Kind;
  state: string;
}): JsonValue[] => {
  const { kind, state } = args;
  const placed = handlerIn({ kind, state, event: CLOCK });
  if (!placed) return [];
  return expressionsIn(placed).flatMap(({ part, expression }) => {
    return part === 'action' || part === 'until' ? [expression] : [];
  });
};

/** What time changes and nobody knows when would be seen late. */
export const nowProblems = (kind: Kind): KindProblem[] => {
  return Object.keys(kind.machine.states).flatMap((state) => {
    return clockReads({ kind, state })
      .filter(({ expression }) => {
        return !comparedWithNow(expression).isKnown;
      })
      .map(({ at }) => {
        return {
          code: 'bad_now' as const,
          at,
          message:
            'a clock compares `now` by <, <=, > or >= with a time that reads no `event`, `generation` or `now`, outside an iterator; or keeps `now` itself',
        };
      });
  });
};

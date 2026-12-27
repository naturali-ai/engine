import { comparedWithNow, isNow } from '../expr/reads';
import type { JsonValue } from '../json';
import { conditionsOf, expressionsIn, handlerIn } from './machine';
import type { KindProblem } from './problem';
import type { Kind } from './types';

type Read = { at: string; expression: JsonValue };

/** The event the host sends when a supervision is due, if the kind has one. */
export const clockOf = (kind: Kind): string | undefined => {
  return Object.keys(kind.events).find((event) => {
    return kind.events[event].class === 'clock';
  });
};

/**
 * All that may change what the clock decides in a state, or what it remembers.
 * An action that fails is apart, in `clockActions`: any other is decided the
 * first time its row is true.
 */
export const clockReads = (args: {
  kind: Kind;
  state: string;
  clock: string;
}): Read[] => {
  const { kind, state, clock } = args;
  const placed = handlerIn({ kind, state, event: clock });
  if (!placed) return [];
  return [
    ...conditionsOf(
      `/machine/states/${state}/confirm`,
      kind.machine.states[state].confirm
    ),
    ...expressionsIn(placed).filter(({ part, expression }) => {
      // `now` changes the memory, and a change wakes the supervision by itself.
      return part !== 'action' && !(part === 'set' && isNow(expression));
    }),
  ];
};

/** Where the action of a row fails, time may mend it. */
export const clockActions = (args: {
  kind: Kind;
  state: string;
  clock: string;
}): JsonValue[] => {
  const { kind, state, clock } = args;
  const placed = handlerIn({ kind, state, event: clock });
  if (!placed) return [];
  return expressionsIn(placed).flatMap(({ part, expression }) => {
    return part === 'action' ? [expression] : [];
  });
};

/** What time changes and nobody knows when would be seen late. */
export const nowProblems = (kind: Kind): KindProblem[] => {
  const clock = clockOf(kind);
  if (clock === undefined) return [];
  return Object.keys(kind.machine.states).flatMap((state) => {
    return clockReads({ kind, state, clock })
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

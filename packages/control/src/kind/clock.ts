import { comparedWithNow, isNow } from '../expr/reads';
import type { JsonValue } from '../json';
import { handlerIn, own } from './machine';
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
  const { at: place, handler } = placed;
  const { refuse, rows } = handler;
  const conditionsOf = (at: string, rows: { when: JsonValue }[] = []) => {
    return rows.map(({ when }, index) => {
      return { at: `${at}/${index}/when`, expression: when };
    });
  };
  return [
    ...conditionsOf(
      `/machine/states/${state}/confirm/${clock}`,
      own(kind.machine.states[state].confirm, clock)
    ),
    ...conditionsOf(`${place}/refuse`, refuse),
    ...conditionsOf(`${place}/rows`, rows),
    ...rows.flatMap(({ set }, index) => {
      return Object.entries(set ?? {})
        .filter(([, expression]) => {
          // It changes the memory, and a change wakes the supervision by itself.
          return !isNow(expression);
        })
        .map(([key, expression]) => {
          return { at: `${place}/rows/${index}/set/${key}`, expression };
        });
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
  return placed.handler.rows.flatMap(({ action }) => {
    return Object.values(action ?? {});
  });
};

/** What time changes and nobody knows when would be seen late. */
export const clockProblems = (kind: Kind): KindProblem[] => {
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

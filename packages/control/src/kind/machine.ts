import type { JsonValue } from '../json';
import type { Confirm, Effect, Handler, Kind, Row } from './types';

/** `undefined` for a name the map only inherits. */
export const own = <T>(
  map: Record<string, T> | undefined,
  key: string
): T | undefined => {
  return map && Object.hasOwn(map, key) ? map[key] : undefined;
};

/** The event the host sends when a supervision is due. No kind declares it. */
export const CLOCK = 'tick';

/** Every event a state handles. */
export const eventsOf = (kind: Kind): string[] => {
  return [CLOCK, ...Object.keys(kind.events)];
};

type PlacedHandler = { at: string; event: string; handler: Handler };

type PlacedConfirm = { at: string; rows: Confirm[] };

const placeHandlers = (args: {
  at: string;
  handlers: Record<string, Handler> | undefined;
}): PlacedHandler[] => {
  return Object.entries(args.handlers ?? {}).map(([event, handler]) => {
    return { at: `${args.at}/${event}`, event, handler };
  });
};

export const handlersOf = (kind: Kind): PlacedHandler[] => {
  const { states, default: defaults } = kind.machine;
  return [
    ...Object.entries(states).flatMap(([name, state]) => {
      return placeHandlers({
        at: `/machine/states/${name}/on`,
        handlers: state.on,
      });
    }),
    ...placeHandlers({ at: '/machine/default', handlers: defaults }),
  ];
};

export const confirmsOf = (kind: Kind): PlacedConfirm[] => {
  return Object.entries(kind.machine.states).map(([name, { confirm }]) => {
    return { at: `/machine/states/${name}/confirm`, rows: confirm ?? [] };
  });
};

/** An expression, where it is, and in which part of a row. */
type RowExpression = {
  at: string;
  part: 'action' | 'set' | 'when';
  expression: JsonValue;
};

export const conditionsOf = (
  at: string,
  rows: { when: JsonValue }[] = []
): RowExpression[] => {
  return rows.map(({ when }, index) => {
    return { at: `${at}/${index}/when`, part: 'when', expression: when };
  });
};

/** Every expression of a handler. Whoever wants only some reads the `part`. */
export const expressionsIn = ({
  at,
  handler,
}: PlacedHandler): RowExpression[] => {
  return [
    ...conditionsOf(`${at}/rows`, handler.rows),
    ...handler.rows.flatMap((row, index) => {
      return (['action', 'set'] as const).flatMap((part) => {
        return Object.entries(row[part] ?? {}).map(([key, expression]) => {
          return { at: `${at}/rows/${index}/${part}/${key}`, part, expression };
        });
      });
    }),
  ];
};

export const effectOf = (row: Row): Effect => {
  if (row.action) return 'acts';
  return row.settle ? 'settles' : 'keeps';
};

/** What the core itself decides, so no kind declares it. */
export const CORE_STATUSES = ['CLOSED', 'CONTROL_INVALID', 'HELD'] as const;

/** What the core itself writes as a reason, so no kind declares it. */
export const CORE_REASONS = [
  'action_too_large',
  'candidates_exceeded',
  'closed',
  'evaluation_failed',
  'memory_invalid',
  'memory_too_large',
  'stopped',
] as const;

export type CoreReason = (typeof CORE_REASONS)[number];

/** How a decision of the core itself is named, linked to the lists above. */
export type Ruling = {
  status: (typeof CORE_STATUSES)[number];
  reason: CoreReason;
};

/** The handler of an event in a state: its own, or else the default one. */
export const handlerIn = (args: {
  kind: Kind;
  state: string;
  event: string;
}): PlacedHandler | undefined => {
  const { kind, state, event } = args;
  const { states, default: defaults } = kind.machine;
  const stated = own(states[state].on, event);
  if (stated) {
    return {
      at: `/machine/states/${state}/on/${event}`,
      event,
      handler: stated,
    };
  }
  const handler = own(defaults, event);
  return handler && { at: `/machine/default/${event}`, event, handler };
};

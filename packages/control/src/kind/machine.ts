import type { JsonValue } from '../json';
import type { Confirm, Effect, Handler, Kind, Outcome, Row } from './types';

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

const placeHandlers = (
  at: string,
  handlers: Record<string, Handler> = {}
): PlacedHandler[] => {
  return Object.entries(handlers).map(([event, handler]) => {
    return { at: `${at}/${event}`, event, handler };
  });
};

const ownHandlers = ({ machine }: Kind, state: string): PlacedHandler[] => {
  return placeHandlers(`/machine/states/${state}/on`, machine.states[state].on);
};

const defaultHandlers = ({ machine }: Kind): PlacedHandler[] => {
  return placeHandlers('/machine/default', machine.default);
};

export const handlersOf = (kind: Kind): PlacedHandler[] => {
  const stated = Object.keys(kind.machine.states).flatMap((state) => {
    return ownHandlers(kind, state);
  });
  return [...stated, ...defaultHandlers(kind)];
};

export const confirmsOf = (kind: Kind): PlacedConfirm[] => {
  return Object.entries(kind.machine.states).map(([name, { confirm }]) => {
    return { at: `/machine/states/${name}/confirm`, rows: confirm ?? [] };
  });
};

/** An expression, where it is, and in which part of a row. */
type RowExpression = {
  at: string;
  part: 'action' | 'set' | 'until' | 'when';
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
      const inMaps = (['action', 'set'] as const).flatMap((part) => {
        return Object.entries(row[part] ?? {}).map(([key, expression]) => {
          return { at: `${at}/rows/${index}/${part}/${key}`, part, expression };
        });
      });
      const { until: expression } = row;
      if (expression === undefined) return inMaps;
      const until = `${at}/rows/${index}/until`;
      return [...inMaps, { at: until, part: 'until' as const, expression }];
    }),
  ];
};

export const effectOf = (row: Row): Effect => {
  if (row.action) return 'acts';
  return row.settle ? 'settles' : 'keeps';
};

/** One outcome the kind declares, and what it does to the open action. */
type Way = {
  at: string;
  outcome: Outcome;
  /** `null` where no row states it. */
  rule_id: string | null;
  effect: Effect;
};

const byRows = (
  at: string,
  rows: (Confirm | Row)[] = [],
  effect?: Effect
): Way[] => {
  return rows.map((row, index) => {
    const way = { at: `${at}/${index}`, outcome: row, rule_id: row.id };
    return { ...way, effect: effect ?? effectOf(row) };
  });
};

const byNone = (at: string, outcome?: Outcome): Way[] => {
  return outcome ? [{ at, outcome, rule_id: null, effect: 'keeps' }] : [];
};

/** What a handler decides: for want of evidence, or by a row. */
export const waysIn = ({ at, handler }: PlacedHandler): Way[] => {
  return [
    ...byNone(`${at}/on_missing`, handler.on_missing),
    ...byRows(`${at}/rows`, handler.rows),
  ];
};

/** What a state decides whatever the handler says: by evidence, or in the end. */
export const exitsOf = (kind: Kind, state: string): Way[] => {
  const { confirm, timeout } = kind.machine.states[state];
  const at = `/machine/states/${state}`;
  return [
    ...byRows(`${at}/confirm`, confirm, 'confirms'),
    ...byNone(`${at}/timeout`, timeout),
  ];
};

/** What the core itself decides, so no kind declares it. */
export const CORE_STATUSES = ['CLOSED', 'CONTROL_INVALID', 'HELD'] as const;

/** Why the data gives no decision. */
export const FAILURES = [
  'action_too_large',
  'candidates_exceeded',
  'evaluation_failed',
  'memory_invalid',
] as const;

/** What the core itself writes as a reason, so no kind declares it. */
export const CORE_REASONS = [...FAILURES, 'closed', 'stopped'] as const;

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
  const handlers = [...ownHandlers(kind, state), ...defaultHandlers(kind)];
  return handlers.find((placed) => {
    return placed.event === event;
  });
};

/** When a state ends by itself, and when a reading counts no more. */
export const deadlinesOf = ({
  inputs,
  machine,
}: Kind): { at: string; expression: JsonValue }[] => {
  return [
    ...inputs.flatMap(({ max_age: expression }, index) => {
      if (expression === undefined) return [];
      return [{ at: `/inputs/${index}/max_age`, expression }];
    }),
    ...Object.entries(machine.states).flatMap(([name, { timeout }]) => {
      if (!timeout) return [];
      const at = `/machine/states/${name}/timeout/after`;
      return [{ at, expression: timeout.after }];
    }),
  ];
};

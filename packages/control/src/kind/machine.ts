import type { Confirm, Handler, Kind } from './types';

/** `undefined` for a name the map only inherits. */
export const own = <T>(
  map: Record<string, T> | undefined,
  key: string
): T | undefined => {
  return map && Object.hasOwn(map, key) ? map[key] : undefined;
};

export type PlacedHandler = { at: string; event: string; handler: Handler };

type PlacedConfirm = { at: string; event: string; rows: Confirm[] };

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
  return Object.entries(kind.machine.states).flatMap(([name, state]) => {
    return Object.entries(state.confirm ?? {}).map(([event, rows]) => {
      return { at: `/machine/states/${name}/confirm/${event}`, event, rows };
    });
  });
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

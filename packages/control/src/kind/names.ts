import { propertiesOf } from '../schema';
import { CLOSE } from './authorize';
import {
  CLOCK,
  CORE_REASONS,
  CORE_STATUSES,
  eventsOf,
  exitsOf,
  handlerIn,
  handlersOf,
  waysIn,
} from './machine';
import type { KindProblem } from './problem';
import { type Kind, RESERVED_MEMORY } from './types';

type Name = { at: string; name: string };

const keysOf = (
  at: string,
  map: Record<string, unknown> | undefined
): Name[] => {
  return Object.keys(map ?? {}).map((name) => {
    return { at: `${at}/${name}`, name };
  });
};

const itemsOf = (at: string, list: string[] | undefined): Name[] => {
  return (list ?? []).map((name, index) => {
    return { at: `${at}/${index}`, name };
  });
};

const undeclared = (args: {
  names: Name[];
  declared: string[];
  what: string;
}): KindProblem[] => {
  return args.names
    .filter(({ name }) => {
      return !args.declared.includes(name);
    })
    .map(({ at, name }) => {
      return {
        code: 'undeclared',
        at,
        message: `the kind declares no ${args.what} "${name}"`,
      };
    });
};

const reserved = (args: { names: Name[]; taken: string[] }): KindProblem[] => {
  return args.names
    .filter(({ name }) => {
      return args.taken.includes(name);
    })
    .map(({ at, name }) => {
      return {
        code: 'reserved',
        at,
        message: `"${name}" belongs to the core`,
      };
    });
};

/** The evidence of every state comes before any deadline. */
const waysOf = (kind: Kind) => {
  const exits = Object.keys(kind.machine.states).flatMap((state) => {
    return exitsOf(kind, state);
  });
  const { confirms = [], keeps = [] } = Object.groupBy(exits, ({ effect }) => {
    return effect;
  });
  return [...handlersOf(kind).flatMap(waysIn), ...confirms, ...keeps];
};

const outcomeProblems = (kind: Kind): KindProblem[] => {
  const ways = waysOf(kind);
  const namesOf = (part: 'reason' | 'status' | 'to'): Name[] => {
    return ways.flatMap(({ at, outcome: { [part]: name } }) => {
      return name === undefined ? [] : [{ at: `${at}/${part}`, name }];
    });
  };
  const initial = { at: '/machine/initial', name: kind.machine.initial };
  return [
    ...undeclared({
      names: namesOf('status'),
      declared: kind.statuses,
      what: 'status',
    }),
    ...undeclared({
      names: namesOf('reason'),
      declared: Object.keys(kind.reasons),
      what: 'reason',
    }),
    ...undeclared({
      names: [initial, ...namesOf('to')],
      declared: Object.keys(kind.machine.states),
      what: 'state',
    }),
  ];
};

const memoryProblems = (kind: Kind): KindProblem[] => {
  const { schema, initial } = kind.memory;
  const writes = handlersOf(kind).flatMap(({ at, handler }) => {
    return handler.rows.flatMap((row, index) => {
      return keysOf(`${at}/rows/${index}/set`, row.set);
    });
  });
  const written = [...writes, ...keysOf('/memory/initial', initial)];
  const declared = propertiesOf(schema) ?? {};
  return [
    ...undeclared({
      names: written,
      declared: [...Object.keys(declared), ...RESERVED_MEMORY],
      what: 'memory key',
    }),
    ...reserved({
      names: [...written, ...keysOf('/memory/schema/properties', declared)],
      taken: RESERVED_MEMORY,
    }),
  ];
};

const referenceProblems = (kind: Kind): KindProblem[] => {
  const roles = Object.entries(kind.roles);
  return [
    ...undeclared({
      names: roles.flatMap(([name, role]) => {
        return itemsOf(`/roles/${name}/events`, role.events);
      }),
      declared: Object.keys(kind.events),
      what: 'event',
    }),
    ...undeclared({
      names: handlersOf(kind).map(({ at, event }) => {
        return { at, name: event };
      }),
      declared: eventsOf(kind),
      what: 'event',
    }),
    ...undeclared({
      names: handlersOf(kind).flatMap(({ at, handler }) => {
        return itemsOf(`${at}/needs`, handler.needs);
      }),
      declared: kind.inputs.map(({ name }) => {
        return name;
      }),
      what: 'input',
    }),
    ...undeclared({
      names: kind.inputs.map(({ observer }, index) => {
        return { at: `/inputs/${index}/observer`, name: observer };
      }),
      declared: Object.keys(kind.roles),
      what: 'role',
    }),
    ...reserved({
      names: keysOf('/events', kind.events),
      taken: [CLOSE, CLOCK],
    }),
    ...reserved({
      names: itemsOf('/statuses', kind.statuses),
      taken: [...CORE_STATUSES],
    }),
    ...reserved({
      names: keysOf('/reasons', kind.reasons),
      taken: [...CORE_REASONS],
    }),
  ];
};

const repeated = (names: Name[]): KindProblem[] => {
  const seen = new Set<string>();
  return names.flatMap(({ at, name }) => {
    if (!seen.has(name)) {
      seen.add(name);
      return [];
    }
    return [
      { code: 'repeated_id' as const, at, message: `"${name}" is repeated` },
    ];
  });
};

/**
 * A record names the state, the event and the id of the row that decided, and
 * evidence may decide at any event.
 */
const repeatedIds = (kind: Kind): KindProblem[] => {
  const decisions = Object.keys(kind.machine.states).flatMap((state) => {
    return eventsOf(kind).flatMap((event) => {
      const placed = handlerIn({ kind, state, event });
      const ways = [...exitsOf(kind, state), ...(placed ? waysIn(placed) : [])];
      const ids = ways.flatMap(({ at, rule_id: name }) => {
        return name === null ? [] : [{ at: `${at}/id`, name }];
      });
      return repeated(ids);
    });
  });
  const inputs = kind.inputs.map(({ name }, index) => {
    return { at: `/inputs/${index}/name`, name };
  });
  return [...decisions, ...repeated(inputs)];
};

/** Every name a kind uses is declared once, and none is the core's. */
export const nameProblems = (kind: Kind): KindProblem[] => {
  return [
    ...outcomeProblems(kind),
    ...memoryProblems(kind),
    ...referenceProblems(kind),
    ...repeatedIds(kind),
  ];
};

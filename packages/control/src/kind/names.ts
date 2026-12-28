import { propertiesOf } from '../schema';
import { CLOSE } from './authorize';
import {
  CLOCK,
  confirmsOf,
  CORE_REASONS,
  CORE_STATUSES,
  eventsOf,
  handlerIn,
  handlersOf,
} from './machine';
import type { KindProblem } from './problem';
import { type Kind, type Outcome, RESERVED_MEMORY } from './types';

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

type PlacedOutcome = { at: string; outcome: Outcome };

const placeRows = (at: string, rows: Outcome[]): PlacedOutcome[] => {
  return rows.map((outcome, index) => {
    return { at: `${at}/${index}`, outcome };
  });
};

const outcomesOf = (kind: Kind): PlacedOutcome[] => {
  return [
    ...handlersOf(kind).flatMap(({ at, handler }) => {
      const missing = handler.on_missing;
      return [
        ...(missing ? [{ at: `${at}/on_missing`, outcome: missing }] : []),
        ...placeRows(`${at}/rows`, handler.rows),
      ];
    }),
    ...confirmsOf(kind).flatMap(({ at, rows }) => {
      return placeRows(at, rows);
    }),
    ...Object.entries(kind.machine.states).flatMap(([name, { timeout }]) => {
      const at = `/machine/states/${name}/timeout`;
      return timeout ? [{ at, outcome: timeout }] : [];
    }),
  ];
};

const outcomeProblems = (kind: Kind): KindProblem[] => {
  const outcomes = outcomesOf(kind);
  return [
    ...undeclared({
      names: outcomes.map(({ at, outcome }) => {
        return { at: `${at}/status`, name: outcome.status };
      }),
      declared: kind.statuses,
      what: 'status',
    }),
    ...undeclared({
      names: outcomes.map(({ at, outcome }) => {
        return { at: `${at}/reason`, name: outcome.reason };
      }),
      declared: Object.keys(kind.reasons),
      what: 'reason',
    }),
    ...undeclared({
      names: [
        { at: '/machine/initial', name: kind.machine.initial },
        ...outcomes.flatMap(({ at, outcome }) => {
          return outcome.to === undefined
            ? []
            : [{ at: `${at}/to`, name: outcome.to }];
        }),
      ],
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
  const idsAt = (at: string, rows: { id: string }[] | undefined): Name[] => {
    return (rows ?? []).map(({ id }, index) => {
      return { at: `${at}/${index}/id`, name: id };
    });
  };
  const decisions = Object.entries(kind.machine.states).flatMap(
    ([state, { confirm }]) => {
      return eventsOf(kind).flatMap((event) => {
        const placed = handlerIn({ kind, state, event });
        return repeated([
          ...idsAt(`/machine/states/${state}/confirm`, confirm),
          ...idsAt(`${placed?.at}/rows`, placed?.handler.rows),
        ]);
      });
    }
  );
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

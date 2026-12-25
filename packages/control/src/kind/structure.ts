import { isJsonObject, type JsonValue } from '../json';
import { costOfSchema, propertiesOf } from '../schema';
import { confirmsOf, handlerIn, handlersOf, own } from './machine';
import type { KindProblem } from './problem';
import type { Kind } from './types';

const rolesOfClass = (kind: Kind, name: string): string[] => {
  return Object.keys(kind.roles).filter((role) => {
    return kind.roles[role].class === name;
  });
};

type Refuse = (at: string, message: string) => void;

const refuseClasses = (kind: Kind, refuse: Refuse): void => {
  const acts = handlersOf(kind).some(({ handler }) => {
    return handler.rows.some(({ action }) => {
      return action !== undefined;
    });
  });
  if (acts && rolesOfClass(kind, 'executor').length !== 1) {
    refuse('/roles', 'a kind that acts declares exactly one executor');
  }
  if (rolesOfClass(kind, 'provisioner').length === 0) {
    refuse('/roles', 'a kind declares who creates and closes its supervisions');
  }
};

const refuseClockSenders = (kind: Kind, refuse: Refuse): void => {
  for (const [name, role] of Object.entries(kind.roles)) {
    for (const [index, event] of (role.events ?? []).entries()) {
      if (own(kind.events, event)?.class === 'clock') {
        refuse(`/roles/${name}/events/${index}`, 'only the host sends a clock');
      }
    }
  }
};

const refuseObservers = (kind: Kind, refuse: Refuse): void => {
  for (const [index, { observer, causation }] of kind.inputs.entries()) {
    const role = own(kind.roles, observer);
    if (!role) continue;
    if (role.class !== 'observer') {
      refuse(`/inputs/${index}/observer`, 'an input is read by an observer');
    }
    const kinds = role.principal_kind ?? ['agent'];
    if (causation && kinds.includes('agent')) {
      refuse(
        `/roles/${observer}/principal_kind`,
        'who confirms the cause of an effect is declared, and is no agent'
      );
    }
  }
};

const roleProblems = (kind: Kind): KindProblem[] => {
  const problems: KindProblem[] = [];
  const refuse: Refuse = (at, message) => {
    problems.push({ code: 'bad_role', at, message });
  };
  refuseClasses(kind, refuse);
  refuseClockSenders(kind, refuse);
  refuseObservers(kind, refuse);
  return problems;
};

const clockProblems = (kind: Kind): KindProblem[] => {
  const clocks = Object.values(kind.events).filter((event) => {
    return event.class === 'clock';
  }).length;
  const waits =
    kind.inputs.length > 0 ||
    Object.values(kind.machine.states).some(({ timeout }) => {
      return timeout !== undefined;
    });
  if (clocks === 1 || (clocks === 0 && !waits)) return [];
  return [
    {
      code: 'bad_clock',
      at: '/events',
      message:
        'a kind has at most one clock, and one if it has inputs or a timeout',
    },
  ];
};

const conditionProblems = (kind: Kind): KindProblem[] => {
  const problems: KindProblem[] = [];
  const refuse = (at: string, message: string) => {
    problems.push({ code: 'bad_rows', at: `${at}/when`, message });
  };
  const alwaysTrue = [
    ...handlersOf(kind).map(({ at, handler }) => {
      return { at: `${at}/refuse`, rows: handler.refuse ?? [] };
    }),
    ...handlersOf(kind).map(({ at, handler }) => {
      return { at: `${at}/rows`, rows: handler.rows.slice(0, -1) };
    }),
    ...confirmsOf(kind),
  ];
  for (const { at, rows } of alwaysTrue) {
    for (const [index, { when }] of rows.entries()) {
      if (when === true) {
        refuse(
          `${at}/${index}`,
          'only the last row of a handler has no condition'
        );
      }
    }
  }
  for (const { at, handler } of handlersOf(kind)) {
    if (handler.rows.at(-1)?.when !== true) {
      refuse(
        `${at}/rows/${handler.rows.length - 1}`,
        'the last row of a handler is `when: true`'
      );
    }
  }
  return problems;
};

const needsProblems = (kind: Kind): KindProblem[] => {
  return handlersOf(kind).flatMap(({ at, event, handler }) => {
    const isClock = own(kind.events, event)?.class === 'clock';
    const isSilent = isClock && kind.inputs.length > 0 && !handler.needs;
    const isOdd = !!handler.needs?.length !== !!handler.on_missing;
    if (!isSilent && !isOdd) return [];
    return [
      {
        code: 'needs_missing' as const,
        at,
        message:
          'a clock handler names its `needs`, or `[]`; `on_missing` says what a handler with needs decides without them',
      },
    ];
  });
};

const coverProblems = (kind: Kind): KindProblem[] => {
  return Object.keys(kind.machine.states).flatMap((state) => {
    return Object.keys(kind.events)
      .filter((event) => {
        return !handlerIn({ kind, state, event });
      })
      .map((event) => {
        return {
          code: 'handler_missing' as const,
          at: `/machine/states/${state}/on/${event}`,
          message: 'every state handles every event, itself or by default',
        };
      });
  });
};

/**
 * What a supervision holds is small, and ajv compiles a schema by recursion.
 */
const MAX_SCHEMA_COST = 512;

const admitsRequired = (schema: JsonValue | undefined): boolean => {
  if (!isJsonObject(schema)) return true;
  const { required = [], additionalProperties, items } = schema;
  const declared = propertiesOf(schema) ?? {};
  const isAdmitted =
    additionalProperties !== false ||
    [required].flat().every((name) => {
      return own(declared, String(name)) !== undefined;
    });
  return (
    isAdmitted && [...Object.values(declared), items].every(admitsRequired)
  );
};

const schemaProblems = (kind: Kind): KindProblem[] => {
  const places = [
    { at: '/config', schema: kind.config },
    { at: '/memory/schema', schema: kind.memory.schema },
    ...Object.entries(kind.events).map(([event, { input }]) => {
      return { at: `/events/${event}/input`, schema: input };
    }),
  ];
  return places.flatMap(({ at, schema }) => {
    const problems: KindProblem[] = [];
    if (costOfSchema(schema) > MAX_SCHEMA_COST) {
      problems.push({
        code: 'too_costly',
        at,
        message: `a schema holds at most ${MAX_SCHEMA_COST} schemas, required names and enum values`,
      });
    }
    if (!admitsRequired(schema)) {
      problems.push({
        code: 'undeclared',
        at,
        message: 'a schema requires a property that it does not let in',
      });
    }
    return problems;
  });
};

/** What each part of a kind owes, whatever the machine does. */
export const structureProblems = (kind: Kind): KindProblem[] => {
  return [
    ...schemaProblems(kind),
    ...roleProblems(kind),
    ...clockProblems(kind),
    ...conditionProblems(kind),
    ...needsProblems(kind),
    ...coverProblems(kind),
  ];
};

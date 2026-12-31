import { MAX_LIST_ITEMS } from '../expr/operators';
import { isJsonObject, type JsonValue } from '../json';
import {
  bytesOfSchema,
  costOfSchema,
  pointerStep,
  propertiesOf,
} from '../schema';
import {
  CLOCK,
  confirmsOf,
  eventsOf,
  handlerIn,
  handlersOf,
  own,
} from './machine';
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

const refuseObservers = (kind: Kind, refuse: Refuse): void => {
  for (const [index, { observer, causation }] of kind.inputs.entries()) {
    const role = own(kind.roles, observer);
    if (!role) continue;
    if (role.class !== 'observer') {
      refuse(`/inputs/${index}/observer`, 'an input is read by an observer');
    }
    if (causation && role.principal_kind?.includes('agent')) {
      refuse(
        `/roles/${observer}/principal_kind`,
        'who confirms the cause of an effect is no agent'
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
  refuseObservers(kind, refuse);
  return problems;
};

const conditionProblems = (kind: Kind): KindProblem[] => {
  const problems: KindProblem[] = [];
  const refuse = (at: string, message: string) => {
    problems.push({ code: 'bad_rows', at: `${at}/when`, message });
  };
  const alwaysTrue = [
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
    const isClock = event === CLOCK;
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
    return eventsOf(kind)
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

const MAX_MEMORY_BYTES = 256 * 1024;

/** The places of the lists a schema lets in longer than an operator reads. */
const overlongLists = (schema: JsonValue | undefined, at: string): string[] => {
  if (!isJsonObject(schema)) return [];
  const { type, maxItems, items } = schema;
  const unsaid = [type].flat().includes('array') ? Infinity : 0;
  const isOverlong = Number(maxItems ?? unsaid) > MAX_LIST_ITEMS;
  return [
    ...(isOverlong ? [`${at}/maxItems`] : []),
    ...overlongLists(items, `${at}/items`),
    ...Object.entries(propertiesOf(schema) ?? {}).flatMap(
      ([name, property]) => {
        return overlongLists(property, `${at}/properties${pointerStep(name)}`);
      }
    ),
  ];
};

/**
 * A list an operator reads says how long it may be, and no value of the memory
 * is ever too large to keep.
 */
const sizeProblems = ({ config, memory }: Kind): KindProblem[] => {
  const problems: KindProblem[] = [
    ...overlongLists(config, '/config'),
    ...overlongLists(memory.schema, '/memory/schema'),
  ].map((at) => {
    const message = `a list takes a maxItems of at most ${MAX_LIST_ITEMS}: an operator reads no longer one`;
    return { code: 'too_large', at, message };
  });
  if (bytesOfSchema(memory.schema) <= MAX_MEMORY_BYTES) return problems;
  const message = `a memory takes at most ${MAX_MEMORY_BYTES} bytes: each text has a maxLength, each list a maxItems and each object \`additionalProperties: false\``;
  return [...problems, { code: 'too_large', at: '/memory/schema', message }];
};

const schemaProblems = (kind: Kind): KindProblem[] => {
  const places = [
    { at: '/config', schema: kind.config },
    { at: '/memory/schema', schema: kind.memory.schema },
    ...Object.entries(kind.events).map(([event, { input }]) => {
      return { at: `/events/${event}/input`, schema: input };
    }),
    ...kind.inputs.map(({ value }, index) => {
      return { at: `/inputs/${index}/value`, schema: value };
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
    ...sizeProblems(kind),
    ...roleProblems(kind),
    ...conditionProblems(kind),
    ...needsProblems(kind),
    ...coverProblems(kind),
  ];
};

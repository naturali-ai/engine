import { checkExpression, type PathShape } from '../expr/check';
import type { JsonValue } from '../json';
import { shapeOf } from '../schema';
import { confirmsOf, handlersOf, own } from './machine';
import type { KindProblem } from './problem';
import { type Kind, type KindInput, RESERVED_MEMORY } from './types';

/** deferred: a bound to calibrate on the conformance kinds before the freeze. */
const MAX_COST = 2 ** 16;

type Roots = Record<string, PathShape>;

/** Expressions one event may evaluate together, so they share one cost. */
type Group = {
  at: string;
  roots: Roots;
  expressions: { at: string; expression: JsonValue }[];
};

const leaves = (names: string[]): PathShape => {
  return Object.fromEntries(
    names.map((name) => {
      return [name, 'leaf' as const];
    })
  );
};

const PRINCIPAL = leaves(['type', 'id', 'kind', 'identity', 'acts_for']);

const inputShape = ({ pick }: KindInput): PathShape => {
  if (pick === 'all') return { status: 'leaf', value: 'any' };
  return {
    status: 'leaf',
    value: 'any',
    observed_at: 'leaf',
    recorded_at: 'leaf',
    deadline: 'leaf',
    observer: leaves(['type', 'id', 'kind', 'identity']),
  };
};

const asRoots = (shape: PathShape): Roots => {
  return typeof shape === 'string' ? {} : shape;
};

const rootsOf = (kind: Kind) => {
  const config = shapeOf(kind.config);
  const memory: PathShape = {
    ...asRoots(shapeOf(kind.memory.schema)),
    ...asRoots(leaves(RESERVED_MEMORY)),
  };
  const inputs: PathShape = Object.fromEntries(
    kind.inputs.map((input) => {
      return [input.name, inputShape(input)];
    })
  );
  const query = { config, memory, generation: 'leaf' as const };
  const eventWith = (input: PathShape): PathShape => {
    return { type: 'leaf', input, principal: PRINCIPAL };
  };
  return {
    config: { config },
    deadline: { config, memory },
    query: { ...query, event: eventWith('any') },
    // What the sender says is no evidence.
    evidence: { ...query, inputs, now: 'leaf' as const },
    decision: (event: string): Roots => {
      const input = own(kind.events, event)?.input;
      return {
        ...query,
        inputs,
        now: 'leaf',
        event: eventWith(input ? shapeOf(input) : 'leaf'),
      };
    },
  };
};

const entriesOf = (at: string, map: Record<string, JsonValue> | undefined) => {
  return Object.entries(map ?? {}).map(([key, expression]) => {
    return { at: `${at}/${key}`, expression };
  });
};

const conditionsOf = (at: string, rows: { when: JsonValue }[] | undefined) => {
  return (rows ?? []).map(({ when }, index) => {
    return { at: `${at}/${index}/when`, expression: when };
  });
};

const configGroups = (kind: Kind, roots: Roots): Group[] => {
  return [
    {
      at: '/config_invariants',
      roots,
      expressions: (kind.config_invariants ?? []).map((expression, index) => {
        return { at: `/config_invariants/${index}`, expression };
      }),
    },
    {
      at: '/memory/initial',
      roots,
      expressions: entriesOf('/memory/initial', kind.memory.initial),
    },
  ];
};

const groupsOf = (kind: Kind): Group[] => {
  const roots = rootsOf(kind);
  return [
    ...configGroups(kind, roots.config),
    {
      at: '/inputs',
      roots: roots.query,
      expressions: kind.inputs.flatMap(({ observation }, index) => {
        const { name: _name, ...queries } = observation;
        return entriesOf(`/inputs/${index}/observation`, queries);
      }),
    },
    {
      // Together: the config is checked against every deadline.
      at: '/machine/states',
      roots: roots.deadline,
      expressions: Object.entries(kind.machine.states).flatMap(
        ([name, { timeout }]) => {
          if (!timeout) return [];
          const at = `/machine/states/${name}/timeout/after`;
          return [{ at, expression: timeout.after }];
        }
      ),
    },
    ...confirmsOf(kind).map(({ at, rows }) => {
      const expressions = conditionsOf(at, rows);
      return { at, roots: roots.evidence, expressions };
    }),
    ...handlersOf(kind).map(({ at, event, handler }) => {
      return {
        at,
        roots: roots.decision(event),
        expressions: [
          ...conditionsOf(`${at}/refuse`, handler.refuse),
          ...conditionsOf(`${at}/rows`, handler.rows),
          ...handler.rows.flatMap(({ action, set }, index) => {
            return [
              ...entriesOf(`${at}/rows/${index}/action`, action),
              ...entriesOf(`${at}/rows/${index}/set`, set),
            ];
          }),
        ],
      };
    }),
  ];
};

const groupProblems = ({ at, roots, expressions }: Group): KindProblem[] => {
  const problems: KindProblem[] = [];
  let total = 0;
  for (const { at: place, expression } of expressions) {
    const checked = checkExpression({ expression, roots });
    total += checked.cost;
    for (const problem of checked.problems) {
      const inside = problem.at === '/' ? '' : problem.at;
      problems.push({ ...problem, at: `${place}${inside}` });
    }
  }
  if (total > MAX_COST) {
    problems.push({
      code: 'too_costly',
      at,
      message: `may visit ${total} nodes, and the limit is ${MAX_COST}`,
    });
  }
  return problems;
};

export const expressionProblems = (kind: Kind): KindProblem[] => {
  return groupsOf(kind).flatMap(groupProblems);
};

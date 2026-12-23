import type { JsonValue, Kind, Observation } from 'src/index';

import {
  type Exploring,
  FIRST_GENERATION,
  generationIn,
  JUST_BEFORE,
  mapLeaves,
  NOW,
} from './model';

type Use = {
  path: string;
  /** The operator around it, or the place it is written to. */
  within: string;
  beside: JsonValue[];
};

const isObject = (node: JsonValue): node is { [key: string]: JsonValue } => {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
};

type Node = { node: JsonValue; within: string; beside: JsonValue[] };

/** What is written to the memory or sent out, each under its name. */
const writtenIn = (key: string, value: JsonValue): Node[] | null => {
  if ((key !== 'set' && key !== 'action') || !isObject(value)) return null;
  return Object.entries(value).map(([name, item]) => {
    return {
      node: item,
      within: key === 'set' ? `set ${name}` : key,
      beside: [],
    };
  });
};

const partsOf = ({ node, within }: Node): Node[] => {
  if (Array.isArray(node)) {
    return node.map((item) => {
      return { node: item, within, beside: node };
    });
  }
  if (!isObject(node)) return [];
  return Object.entries(node).flatMap(([key, value]) => {
    return writtenIn(key, value) ?? [{ node: value, within: key, beside: [] }];
  });
};

const USES = new WeakMap<Kind, Use[]>();

/** Every `var` of the machine and of the inputs, and what is done with it. */
const usesOf = (kind: Kind): Use[] => {
  const known = USES.get(kind);
  if (known) return known;
  const { machine, inputs } = kind;
  const node = JSON.parse(JSON.stringify([machine, inputs]));
  const nodes: Node[] = [{ node, within: '', beside: [] }];
  const uses: Use[] = [];
  // The list grows while it is read.
  for (const next of nodes) {
    const { node: inner, within, beside } = next;
    if (isObject(inner) && typeof inner.var === 'string') {
      uses.push({ path: inner.var, within, beside });
    } else nodes.push(...partsOf(next));
  }
  USES.set(kind, uses);
  return uses;
};

/** What the rows write to each key of the memory. */
const writesOf = ({ machine }: Kind): [string, JsonValue][] => {
  const writes: [string, JsonValue][] = [];
  JSON.stringify(machine, (key, value) => {
    if (key === 'set' && isObject(value)) writes.push(...Object.entries(value));
    return value;
  });
  return writes;
};

const isVar = (node: JsonValue, path: string): boolean => {
  return isObject(node) && node.var === path;
};

/** The keys of the memory that some row sets to the generation. */
const generationKeys = (kind: Kind): string[] => {
  return writesOf(kind)
    .filter(([, value]) => {
      return isVar(value, 'generation');
    })
    .map(([key]) => {
      return key;
    });
};

const PATHS = new WeakMap<Kind, Set<string>>();

/** All that holds a generation: what keeps one, and what is sent to match it. */
const generationPaths = (kind: Kind): Set<string> => {
  const known = PATHS.get(kind);
  if (known) return known;
  const kept = generationKeys(kind).map((key) => {
    return `memory.${key}`;
  });
  const paths = new Set(['memory.open_action', ...kept]);
  for (const { path, beside } of usesOf(kind)) {
    if (!paths.has(path)) continue;
    for (const node of beside) {
      const other = isObject(node) ? String(node.var) : '';
      if (other.startsWith('event.input.')) paths.add(other);
    }
  }
  PATHS.set(kind, paths);
  return paths;
};

/** Generations may be kept, sent out, and told apart: never counted with. */
const areGenerationsOpaque = (kind: Kind): boolean => {
  const keys = generationKeys(kind);
  const paths = generationPaths(kind);
  const areUsedSo = usesOf(kind).every(({ path, within, beside }) => {
    if (within === 'action') return true;
    if (path === 'generation') return within.startsWith('set ');
    if (!paths.has(path)) return true;
    return (
      ['!=', '=='].includes(within) &&
      beside.every((node) => {
        return node === 0 || (isObject(node) && paths.has(String(node.var)));
      })
    );
  });
  const areWrittenSo = writesOf(kind).every(([key, value]) => {
    if (isVar(value, 'generation')) return true;
    const isKept = JSON.stringify(value).includes('{"var":"generation"}');
    return !isKept && (!keys.includes(key) || value === 0);
  });
  const { schema, initial } = kind.memory;
  const { properties } = schema;
  const areFree = keys.every((key) => {
    const own = isObject(properties) ? properties[key] : null;
    const allowed = ['{"type":"integer"}', '{"type":"integer","minimum":0}'];
    return initial[key] === 0 && allowed.includes(JSON.stringify(own));
  });
  return areUsedSo && areWrittenSo && areFree;
};

const TIMES = /entered_at|observed_at|recorded_at|deadline|observation_id/;

/** A whole value would carry times and generations along. */
const WHOLE = /^(now|memory|event|event\.input|inputs(\.[^.]+(\.value)?)?)$/;

const holdsTime = (value: unknown): boolean => {
  return /\d{4}-\d\d-\d\dT/.test(JSON.stringify(value) ?? '');
};

export const refuse = (what: string): never => {
  throw new Error(`the explorer cannot reduce ${what}`);
};

/** What an expression answers of many readings: some of them, or one of each. */
type Held = 'none' | 'some' | 'first';

/**
 * Those that keep the first of the equal answer another reading in another
 * order, so what they answer may only be counted. The keys are written in the
 * kind, and none tells a time.
 */
const heldByKeys = (
  operator: string,
  args: JsonValue[],
  held: Held[]
): Held => {
  const isDistinct = operator === 'distinct_by';
  if (!isDistinct && !operator.startsWith('set_')) {
    return refuse('many readings at once');
  }
  const keys = args.slice(isDistinct ? 1 : 2);
  const isPlain = keys.flat().every((key) => {
    return typeof key === 'string' && !TIMES.test(key);
  });
  if (keys.length === 0 || !isPlain) refuse('many readings compared whole');
  if (held.includes('first')) refuse('the first of many readings');
  const isRight = held[0] === 'none' && operator !== 'set_union';
  return isRight ? 'none' : 'first';
};

const heldByOperator = (
  operator: string,
  args: JsonValue[],
  held: Held[]
): Held => {
  const isFree = held.every((each) => {
    return each === 'none';
  });
  if (isFree || operator === 'len') return 'none';
  if (['all', 'some'].includes(operator)) {
    // What comes after the answer is not read, and could fail.
    refuse('the first of many readings');
  }
  if (operator !== 'filter') {
    return heldByKeys(operator, args, held);
  }
  if (held.includes('first')) refuse('the first of many readings');
  return 'some';
};

/** Each reading holds its times and its place, which the reduction changes. */
const heldIn = (node: JsonValue, lists: Set<string>): Held => {
  const within = (item: JsonValue): Held => {
    return heldIn(item, lists);
  };
  if (Array.isArray(node)) {
    const isFree = node.every((item) => {
      return within(item) === 'none';
    });
    return isFree ? 'none' : refuse('many readings in a list');
  }
  if (!isObject(node)) return 'none';
  if (typeof node.var === 'string') {
    return lists.has(node.var) ? 'some' : 'none';
  }
  const [[operator, given] = ['', null]] = Object.entries(node);
  const args = Array.isArray(given) ? given : [given];
  return heldByOperator(operator, args, args.map(within));
};

/** Every expression a rule evaluates, whole. */
const requireModelledLists = (kind: Kind, lists: Set<string>): void => {
  const isBare = usesOf(kind).some(({ path }) => {
    return path === 'item';
  });
  if (lists.size > 0 && isBare) refuse('a whole reading');
  // With none that is `ok`, it is the status of the first.
  const areStatusesTold = usesOf(kind).every(({ path, within, beside }) => {
    const isStatus = lists.has(path.replace(/status$/, 'value'));
    const isTold = ['!=', '=='].includes(within) && beside.includes('ok');
    return !isStatus || !path.endsWith('.status') || isTold;
  });
  if (!areStatusesTold) refuse('the status of many readings');
  JSON.stringify([kind.machine, kind.inputs], (key, value) => {
    const isWritten = key === 'set' || key === 'action';
    const expressions = isWritten ? Object.values(value) : [];
    if (key === 'when') expressions.push(value);
    for (const expression of expressions) {
      const held = heldIn(expression as JsonValue, lists);
      if (held !== 'none') refuse('many readings kept');
    }
    return value;
  });
};

const requireModelledInputs = (
  kind: Kind,
  uses: Use[],
  lists: Set<string>
): void => {
  if (
    kind.inputs.some(({ age_from }) => {
      return age_from === 'observed';
    })
  ) {
    refuse('the age of what was observed');
  }
  const queries = uses.filter(({ path, within }) => {
    return within === 'revision' && !/^(config|memory)\./.test(path);
  });
  if (queries.length > 0) refuse('a revision that no state holds');
  requireModelledLists(kind, lists);
};

/**
 * Refuses a kind unless all it does is known to survive the reduction. What a
 * kind to come needs is added here, with the reduction that keeps it.
 */
export const requireModelled = <W>({ kind, config }: Exploring<W>): void => {
  const uses = usesOf(kind);
  if (!areGenerationsOpaque(kind)) refuse('what it does to generations');
  const lists = new Set(
    kind.inputs.flatMap(({ name, pick }) => {
      return pick === 'all' ? [`inputs.${name}.value`] : [];
    })
  );
  for (const { path } of uses) {
    const isNested = path !== 'generation' && path.endsWith('generation');
    const isWhole = WHOLE.test(path) && !lists.has(path);
    if (TIMES.test(path) || isWhole || isNested) refuse(path);
  }
  const adds = JSON.stringify([kind.machine, kind.inputs]).includes('time_add');
  if (adds || holdsTime([kind, config])) refuse('a time of its own');
  requireModelledInputs(kind, uses, lists);
};

/** Every number in the value, with the path to it. */
const numbersIn = (value: unknown, path: string): [string, number][] => {
  if (typeof value === 'number') return [[path, value]];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    return numbersIn(item, `${path}.${key}`);
  });
};

/** Refuses a reading that the reduction would not keep as it is. */
export const requireModelledReading = (
  { inputs }: Kind,
  others: Observation[],
  {
    revision,
    stream_id,
    name,
    subject,
    observer,
    value,
    observed_at,
    causation,
  }: Observation
): void => {
  const source = JSON.stringify([name, subject, observer]);
  // The last of two streams would be told by its time.
  const isCounted = inputs.every(({ observation, pick }) => {
    return observation.name !== name || pick === 'all';
  });
  const isAlone = others.every((other) => {
    const known = [other.name, other.subject, other.observer];
    return other.stream_id === stream_id
      ? JSON.stringify(known) === source
      : other.name !== name || isCounted;
  });
  if (!isAlone) refuse('a name with two streams, or a stream of two sources');
  // The last of its stream hides the others from an input that asks for none.
  const isAsked = inputs.every(({ observation }) => {
    return observation.name !== name || observation.revision !== undefined;
  });
  if (revision !== null && !isAsked) refuse('a revision that nobody asks for');
  if (causation !== null && generationIn(causation) === null) {
    refuse('a causation by no generation');
  }
  if (!observed_at || observed_at > JUST_BEFORE)
    refuse('what is observed when recorded');
  if (holdsTime(value)) refuse('a reading of a time');
  const holdsGeneration = numbersIn(value, '').some(([, number]) => {
    return number >= FIRST_GENERATION;
  });
  if (holdsGeneration) refuse('a reading of a generation');
};

/**
 * Refuses a time that the world makes up: the distance from it to those of the
 * line would be lost.
 */
export const requireModelledTimes = (
  from: unknown,
  world: unknown,
  observes: unknown = null
): void => {
  if (world === from && !observes) return;
  const timesIn = (value: unknown): string[] => {
    return JSON.stringify(value)?.match(/\d{4}-\d\d-\d\dT[^"]*/g) ?? [];
  };
  const known = [NOW, JUST_BEFORE, ...timesIn(from)];
  const isKnown = timesIn([world, observes]).every((time) => {
    return known.includes(time);
  });
  if (!isKnown) refuse('a time that the world makes up');
  mapLeaves(world, (leaf, key) => {
    if (key !== 'observed_at' && holdsTime(leaf)) refuse(`a time as ${key}`);
    return leaf;
  });
};

/** Refuses an input where a generation and a quantity could be confused. */
export const requireModelledInput = (kind: Kind, input: unknown): void => {
  if (holdsTime(input)) refuse('an input with a time');
  const paths = generationPaths(kind);
  const uses = usesOf(kind);
  for (const [path, number] of numbersIn(input, 'event.input')) {
    const isRead = uses.some((use) => {
      return `${path}.`.startsWith(`${use.path}.`);
    });
    const isConfused = number >= FIRST_GENERATION !== paths.has(path);
    if (isRead && number > 0 && isConfused)
      refuse(`the number sent as ${path}`);
  }
};

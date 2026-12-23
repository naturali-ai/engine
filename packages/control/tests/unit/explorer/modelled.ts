import type { JsonValue, Kind, Observation } from 'src/index';

import {
  type Exploring,
  FIRST_GENERATION,
  generationIn,
  JUST_BEFORE,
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

/** Every `var` of the machine and of the inputs, and what is done with it. */
const usesOf = ({ machine, inputs }: Kind): Use[] => {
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

const requireModelledInputs = ({ inputs }: Kind): void => {
  const names = inputs.map(({ observation }) => {
    return observation.name;
  });
  if (new Set(names).size < names.length) refuse('two inputs of one name');
  for (const { pick, age_from, observation } of inputs) {
    if (pick !== 'latest') refuse('many readings at once');
    if (age_from === 'observed') refuse('the age of what was observed');
    if (observation.revision !== undefined) refuse('a revision');
  }
};

/**
 * Refuses a kind unless all it does is known to survive the reduction. What a
 * kind to come needs is added here, with the reduction that keeps it.
 */
export const requireModelled = <W>({ kind, config }: Exploring<W>): void => {
  const uses = usesOf(kind);
  if (!areGenerationsOpaque(kind)) refuse('what it does to generations');
  for (const { path } of uses) {
    const isNested = path !== 'generation' && path.endsWith('generation');
    if (TIMES.test(path) || WHOLE.test(path) || isNested) refuse(path);
  }
  const adds = JSON.stringify([kind.machine, kind.inputs]).includes('time_add');
  if (adds || holdsTime([kind, config])) refuse('a time of its own');
  requireModelledInputs(kind);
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
  others: Observation[],
  {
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
  const isAlone = others.every((other) => {
    const known = [other.name, other.subject, other.observer];
    return other.stream_id === stream_id
      ? JSON.stringify(known) === source
      : other.name !== name;
  });
  if (!isAlone) refuse('a name with two streams, or a stream of two sources');
  if (causation !== null && generationIn(causation) === null) {
    refuse('a causation by no generation');
  }
  if (observed_at > JUST_BEFORE) refuse('what is observed when recorded');
  if (holdsTime(value)) refuse('a reading of a time');
  const holdsGeneration = numbersIn(value, '').some(([, number]) => {
    return number >= FIRST_GENERATION;
  });
  if (holdsGeneration) refuse('a reading of a generation');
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

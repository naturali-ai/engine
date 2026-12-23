import type { JsonValue, Kind, Observation } from 'src/index';

import { type Exploring, JUST_BEFORE } from './model';

type Use = {
  /** What is read. A constant is `=` and itself. */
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
    const node = typeof item === 'object' ? item : { var: `=${item}` };
    return { node, within: key === 'set' ? `set ${name}` : key, beside: [] };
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

/** The keys of the memory that some row sets to the generation. */
export const generationKeys = (kind: Kind): string[] => {
  return usesOf(kind)
    .filter(({ path, within }) => {
      return path === 'generation' && within.startsWith('set ');
    })
    .map(({ within }) => {
      return within.slice('set '.length);
    });
};

const isGenerationOr0 = (node: JsonValue, paths: Set<string>): boolean => {
  if (!isObject(node)) return node === 0;
  const path = String(node.var);
  return paths.has(path) || path.startsWith('event.input.');
};

/** Generations may be kept, sent out, and told apart: never counted with. */
const areGenerationsOpaque = (kind: Kind, uses: Use[]): boolean => {
  const keys = generationKeys(kind);
  const kept = keys.map((key) => {
    return `memory.${key}`;
  });
  const paths = new Set(['memory.open_action', ...kept]);
  const areUsedSo = uses.every(({ path, within, beside }) => {
    const target = within.startsWith('set ') ? within.slice(4) : null;
    if (target !== null && keys.includes(target)) {
      return path === 'generation' || path === '=0';
    }
    if (path === 'generation') return false;
    if (!paths.has(path) || within === 'action') return true;
    return (
      ['!=', '=='].includes(within) &&
      beside.every((node) => {
        return isGenerationOr0(node, paths);
      })
    );
  });
  const { schema, initial } = kind.memory;
  const { properties } = schema;
  const areFree = keys.every((key) => {
    const own = isObject(properties) ? properties[key] : null;
    const allowed = ['{"type":"integer"}', '{"type":"integer","minimum":0}'];
    return initial[key] === 0 && allowed.includes(JSON.stringify(own));
  });
  return areUsedSo && areFree;
};

const TIMES = /entered_at|observed_at|recorded_at|deadline|observation_id/;

/** A whole value would carry times and generations along. */
const WHOLE = /^(now|memory|event|event\.input|inputs(\.[^.]+(\.value)?)?)$/;

const holdsTime = (value: unknown): boolean => {
  return /\d{4}-\d\d-\d\dT/.test(JSON.stringify(value) ?? '');
};

const refuse = (what: string): never => {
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
  if (!areGenerationsOpaque(kind, uses)) refuse('what it does to generations');
  for (const { path } of uses) {
    const isNested = path !== 'generation' && path.endsWith('generation');
    if (TIMES.test(path) || WHOLE.test(path) || isNested) refuse(path);
  }
  const adds = JSON.stringify([kind.machine, kind.inputs]).includes('time_add');
  if (adds || holdsTime([kind, config])) refuse('a time of its own');
  requireModelledInputs(kind);
};

/** Refuses a reading that the reduction would not keep as it is. */
export const requireModelledReading = (
  others: Observation[],
  { stream_id, name, value, observed_at }: Observation
): void => {
  const isAlone = others.every((other) => {
    return (other.stream_id === stream_id) === (other.name === name);
  });
  if (!isAlone) refuse('a name with two streams, or a stream with two names');
  if (observed_at > JUST_BEFORE) refuse('what is observed when recorded');
  if (holdsTime(value)) refuse('a reading of a time');
};

export const requireModelledInput = (input: unknown): void => {
  if (holdsTime(input)) refuse('an input with a time');
};

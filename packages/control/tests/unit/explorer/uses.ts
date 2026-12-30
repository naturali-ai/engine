import type { JsonValue, Kind } from 'src/index';

export const refuse = (what: string): never => {
  throw new Error(`the explorer cannot reduce ${what}`);
};

export type Use = {
  path: string;
  /** The operator around it, or the place it is written to. */
  within: string;
  beside: JsonValue[];
};

export const isObject = (
  node: JsonValue
): node is { [key: string]: JsonValue } => {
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
export const usesOf = (kind: Kind): Use[] => {
  const known = USES.get(kind);
  if (known) return known;
  const { machine, inputs } = kind;
  // An `until` only shortens the life of an action, which the explorer takes to
  // be that of its state: every order of events it may cut off is still tried.
  // That holds where it is a time or `null`, as in the conformance kinds.
  const text = JSON.stringify([machine, inputs], function (key, value) {
    return key === 'until' && 'action' in this ? undefined : value;
  });
  const node = JSON.parse(text);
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
export const writesOf = ({ machine }: Kind): [string, JsonValue][] => {
  const writes: [string, JsonValue][] = [];
  JSON.stringify(machine, (key, value) => {
    if (key === 'set' && isObject(value)) writes.push(...Object.entries(value));
    return value;
  });
  return writes;
};

export const isVar = (node: JsonValue, path: string): boolean => {
  return isObject(node) && node.var === path;
};

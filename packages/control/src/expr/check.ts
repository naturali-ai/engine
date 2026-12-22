import type { JsonValue } from '../json';
import { arityOf, isIterator, MAX_ITERATED_ITEMS, readNode } from './syntax';

/** `leaf` ends a path; `any` is a value nobody declared the inside of. */
export type PathShape = 'any' | 'leaf' | { [key: string]: PathShape };

export type ExpressionProblem = {
  code:
    | 'bad_arity'
    | 'bad_path'
    | 'nested_iterator'
    | 'too_deep'
    | 'unknown_operator';
  /** Where in the expression, as `/operator/argument`. */
  at: string;
  message: string;
};

const MAX_DEPTH = 32;

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

type Roots = Record<string, PathShape>;

const isAllowedPath = (args: { path: JsonValue; roots: Roots }): boolean => {
  if (typeof args.path !== 'string') return false;
  let shape: PathShape = args.roots;
  for (const segment of args.path.split('.')) {
    if (!SEGMENT.test(segment) || shape === 'leaf') return false;
    if (shape === 'any') continue;
    if (!Object.hasOwn(shape, segment)) return false;
    shape = shape[segment];
  }
  return typeof shape === 'string' || args.path.includes('.');
};

type Visit = {
  expression: JsonValue;
  at: string;
  depth: number;
  roots: Roots;
  inIterator: boolean;
  /** How many times one evaluation can reach this node. */
  times: number;
};

type Refusal = Pick<ExpressionProblem, 'code' | 'message'>;

const childOf = (args: {
  visit: Visit;
  expression: JsonValue;
  step: string;
}): Visit => {
  const { visit, expression, step } = args;
  return {
    ...visit,
    expression,
    at: `${visit.at}/${step}`,
    depth: visit.depth + 1,
  };
};

const refusalOfCall = (args: {
  operator: string;
  args: JsonValue;
  inIterator: boolean;
}): Refusal | undefined => {
  const { operator } = args;
  const count = Array.isArray(args.args) ? args.args.length : -1;
  const { min = 0, max = count } = arityOf(operator) ?? {};
  if (count < min || count > max) {
    return {
      code: 'bad_arity',
      message: `${operator} has the wrong arguments`,
    };
  }
  if (args.inIterator && isIterator(operator)) {
    return {
      code: 'nested_iterator',
      message: 'an iterator holds no other iterator',
    };
  }
  return undefined;
};

const childrenOfCall = (args: {
  visit: Visit;
  operator: string;
  args: JsonValue[];
}): Visit[] => {
  const children = args.args.map((expression, index) => {
    return childOf({
      visit: args.visit,
      expression,
      step: `${args.operator}/${index}`,
    });
  });
  if (!isIterator(args.operator)) return children;
  const [list, body] = children;
  return [
    { ...list, inIterator: true },
    {
      ...body,
      roots: { ...body.roots, item: 'any' },
      inIterator: true,
      times: body.times * MAX_ITERATED_ITEMS,
    },
  ];
};

const readVisit = (visit: Visit): Refusal | Visit[] => {
  if (visit.depth > MAX_DEPTH) {
    return {
      code: 'too_deep',
      message: `an expression nests at most ${MAX_DEPTH}`,
    };
  }
  const node = readNode(visit.expression);
  if (node.type === 'unknown') {
    return {
      code: 'unknown_operator',
      message: 'an object must be exactly one known operator',
    };
  }
  if (node.type === 'var') {
    if (isAllowedPath({ path: node.path, roots: visit.roots })) return [];
    return {
      code: 'bad_path',
      message: `${JSON.stringify(node.path)} is not a declared path`,
    };
  }
  if (node.type === 'list') {
    return node.items.map((expression, index) => {
      return childOf({ visit, expression, step: `${index}` });
    });
  }
  if (node.type === 'literal') return [];
  const { operator, args } = node;
  const refusal = refusalOfCall({
    operator,
    args,
    inIterator: visit.inIterator,
  });
  if (refusal || !Array.isArray(args)) return refusal ?? [];
  return childrenOfCall({ visit, operator, args });
};

/**
 * What publication refuses, and the most nodes one evaluation can visit. The
 * cost holds because evaluation refuses a list over `MAX_ITERATED_ITEMS`, and
 * an answer stays small because no iterator reads another's.
 */
export const checkExpression = (args: {
  expression: JsonValue;
  roots: Roots;
}): { problems: ExpressionProblem[]; cost: number } => {
  const problems: ExpressionProblem[] = [];
  const pending: Visit[] = [
    { ...args, at: '', depth: 1, inIterator: false, times: 1 },
  ];
  let cost = 0;
  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    cost += visit.times;
    const read = readVisit(visit);
    if (Array.isArray(read)) {
      for (const child of read.reverse()) pending.push(child);
    } else {
      problems.push({ ...read, at: visit.at || '/' });
    }
  }
  return { problems, cost };
};

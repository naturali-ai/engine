import { type JsonValue, MAX_CANONICAL_LENGTH } from '../json';
import type { SyntaxRefusal } from './error';
import { MAX_LIST_ITEMS } from './operators';
import { isIterator, KEYS_AT, readNode } from './syntax';

/**
 * `leaf` ends a path; `any` is a value nobody declared the inside of; a list
 * ends a path, and holds the shape an iterator gives its `item`.
 */
export type PathShape =
  'any' | 'leaf' | readonly [PathShape] | { [key: string]: PathShape };

export const isListShape = (
  shape: PathShape
): shape is readonly [PathShape] => {
  return Array.isArray(shape);
};

export type ExpressionProblem = {
  code: SyntaxRefusal['code'] | 'bad_path' | 'nested_iterator' | 'too_deep';
  /** Where in the expression, as `/operator/argument`. */
  at: string;
  message: string;
};

const MAX_DEPTH = 32;

const MAX_PATH_LENGTH = 1024;

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

type Roots = Record<string, PathShape>;

/** What a path names, or `undefined` when it names nothing declared. */
const shapeAt = (args: {
  path: JsonValue;
  roots: Roots;
}): PathShape | undefined => {
  if (typeof args.path !== 'string') return undefined;
  if (args.path.length > MAX_PATH_LENGTH) return undefined;
  let shape: PathShape = args.roots;
  for (const segment of args.path.split('.')) {
    if (!SEGMENT.test(segment)) return undefined;
    if (shape === 'leaf' || isListShape(shape)) return undefined;
    if (shape === 'any') continue;
    if (!Object.hasOwn(shape, segment)) return undefined;
    shape = shape[segment];
  }
  return shape;
};

const isAllowedPath = (args: { path: JsonValue; roots: Roots }): boolean => {
  const shape = shapeAt(args);
  if (shape === undefined || typeof args.path !== 'string') return false;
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

/** What an iterator's `item` is: declared only of a list read by its path. */
const itemOf = (list: Visit): PathShape => {
  const node = readNode(list.expression);
  if (node.type !== 'var') return 'any';
  const shape = shapeAt({ path: node.path, roots: list.roots });
  return shape !== undefined && isListShape(shape) ? shape[0] : 'any';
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
      roots: { ...body.roots, item: itemOf(list) },
      inIterator: true,
      times: body.times * MAX_LIST_ITEMS,
    },
  ];
};

/** One node for each 256 characters such an operator may write. */
const COMPARISON_COST = MAX_CANONICAL_LENGTH / 256;

const weightOf = (expression: JsonValue): number => {
  const node = readNode(expression);
  const compares =
    node.type === 'call' && Object.hasOwn(KEYS_AT, node.operator);
  return compares ? COMPARISON_COST : 1;
};

const readVisit = (visit: Visit): Refusal | Visit[] => {
  if (visit.depth > MAX_DEPTH) {
    return {
      code: 'too_deep',
      message: `an expression nests at most ${MAX_DEPTH}`,
    };
  }
  const node = readNode(visit.expression);
  if (node.type === 'refused') return node.refusal;
  if (node.type === 'var') {
    if (isAllowedPath({ path: node.path, roots: visit.roots })) return [];
    return {
      code: 'bad_path',
      message: `var takes a declared path of plain names, written as text of at most ${MAX_PATH_LENGTH} characters`,
    };
  }
  if (node.type === 'list') {
    return node.items.map((expression, index) => {
      return childOf({ visit, expression, step: `${index}` });
    });
  }
  if (node.type === 'literal') return [];
  const { operator, args } = node;
  if (visit.inIterator && isIterator(operator)) {
    return {
      code: 'nested_iterator',
      message: 'an iterator holds no other iterator',
    };
  }
  return childrenOfCall({ visit, operator, args });
};

/**
 * The first problem publication refuses, or none and the most nodes one
 * evaluation can visit, where an operator that compares whole items counts as
 * many. Work and memory stay in proportion to that cost: an operator reads lists
 * of at most `MAX_LIST_ITEMS`, and no iterator reads another's answer.
 */
export const checkExpression = (args: {
  expression: JsonValue;
  roots: Roots;
}): { problems: ExpressionProblem[]; cost: number } => {
  const pending: Visit[] = [
    { ...args, at: '', depth: 1, inIterator: false, times: 1 },
  ];
  let cost = 0;
  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    cost += visit.times * weightOf(visit.expression);
    const read = readVisit(visit);
    if (!Array.isArray(read)) {
      return { problems: [{ ...read, at: visit.at || '/' }], cost };
    }
    for (const child of read.reverse()) pending.push(child);
  }
  return { problems: [], cost };
};

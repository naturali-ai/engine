import type { JsonValue } from '../json';
import { isIterator, readNode } from './syntax';

const ORDER = ['<', '<=', '>', '>='];

export const isNow = (expression: JsonValue): boolean => {
  const node = readNode(expression);
  return node.type === 'var' && node.path === 'now';
};

/** The other side of an order comparison with `now`, if it is one. */
const comparedSide = (operator: string, args: JsonValue[]) => {
  const [left, right] = args;
  if (!ORDER.includes(operator) || isNow(left) === isNow(right)) {
    return undefined;
  }
  return isNow(left) ? right : left;
};

/** Whether a checked expression reads a path of one of these roots. */
export const readsRoot = (args: {
  expression: JsonValue;
  roots: string[];
}): boolean => {
  const { expression, roots } = args;
  const node = readNode(expression);
  if (node.type === 'var') {
    return (
      typeof node.path === 'string' && roots.includes(node.path.split('.')[0])
    );
  }
  if (node.type !== 'call' && node.type !== 'list') return false;
  const parts = node.type === 'call' ? node.args : node.items;
  return parts.some((part) => {
    return readsRoot({ expression: part, roots });
  });
};

/** The seconds each `time_add` of a checked expression takes, and where. */
export const addedSeconds = (args: {
  expression: JsonValue;
  at: string;
}): { expression: JsonValue; at: string }[] => {
  const { expression, at } = args;
  const node = readNode(expression);
  if (node.type !== 'call' && node.type !== 'list') return [];
  const [parts, step] =
    node.type === 'call'
      ? [node.args, `${at}/${node.operator}`]
      : [node.items, at];
  return parts.flatMap((part, index) => {
    const place = { expression: part, at: `${step}/${index}` };
    const isAdded =
      node.type === 'call' && node.operator === 'time_add' && index === 1;
    return [...(isAdded ? [place] : []), ...addedSeconds(place)];
  });
};

/**
 * What a checked expression compares `now` with: where time alone changes its
 * answer. `isKnown` is false when no time says when to look again: it reads
 * `now` in another way, for each item of a list, or against what the next event
 * changes by itself.
 */
export const comparedWithNow = (
  expression: JsonValue
): { times: JsonValue[]; isKnown: boolean } => {
  const times: JsonValue[] = [];
  let isKnown = true;
  const visit = (part: JsonValue, inIterator: boolean): void => {
    const node = readNode(part);
    if (isNow(part)) isKnown = false;
    if (node.type === 'list') {
      for (const item of node.items) visit(item, inIterator);
    }
    if (node.type !== 'call') return;
    const inside = inIterator || isIterator(node.operator);
    const time = inside ? undefined : comparedSide(node.operator, node.args);
    if (time === undefined) {
      for (const argument of node.args) visit(argument, inside);
      return;
    }
    times.push(time);
    if (
      readsRoot({ expression: time, roots: ['event', 'generation', 'now'] })
    ) {
      isKnown = false;
    }
  };
  visit(expression, false);
  return { times, isKnown };
};

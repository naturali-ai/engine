import { isJsonObject, type JsonObject, type JsonValue } from '../json';
import { ExpressionError, mismatch } from './error';
import { asBoolean, OPERATORS } from './operators';
import { isIterator, MAX_ITERATED_ITEMS, readNode } from './syntax';

type Evaluate = (args: {
  expression: JsonValue;
  scope: JsonObject;
}) => JsonValue;

type Call = {
  operator: string;
  args: JsonValue[];
  scope: JsonObject;
  evaluate: Evaluate;
};

const unknownOperator = (): ExpressionError => {
  return new ExpressionError({
    reason: 'unknown_operator',
    message: 'an object must be exactly one known operator',
  });
};

const readPath = (args: { path: JsonValue; scope: JsonObject }): JsonValue => {
  if (typeof args.path !== 'string') throw mismatch('a literal path');
  let value: JsonValue = args.scope;
  for (const key of args.path.split('.')) {
    if (value === null) return null;
    if (!isJsonObject(value)) throw mismatch('an object along the path');
    value = Object.hasOwn(value, key) ? value[key] : null;
  }
  return value;
};

const evaluateLazy = (args: Call): JsonValue => {
  const { operator, scope, evaluate } = args;
  const test = (expression: JsonValue) => {
    return asBoolean(evaluate({ expression, scope }));
  };
  if (operator === 'and') return args.args.every(test);
  if (operator === 'or') return args.args.some(test);
  const [condition, whenTrue, whenFalse] = args.args;
  return evaluate({
    expression: test(condition) ? whenTrue : whenFalse,
    scope,
  });
};

const evaluateIterator = (args: Call): JsonValue => {
  const { evaluate } = args;
  const [source, body] = args.args;
  const list = evaluate({ expression: source, scope: args.scope });
  if (!Array.isArray(list)) throw mismatch('a list');
  if (list.length > MAX_ITERATED_ITEMS) {
    throw new ExpressionError({
      reason: 'list_too_long',
      message: `an iterated list has at most ${MAX_ITERATED_ITEMS} items`,
    });
  }
  const answer = (item: JsonValue) => {
    return evaluate({ expression: body, scope: { ...args.scope, item } });
  };
  const test = (item: JsonValue) => {
    return asBoolean(answer(item));
  };
  if (args.operator === 'map') return list.map(answer);
  if (args.operator === 'filter') return list.filter(test);
  return args.operator === 'some' ? list.some(test) : list.every(test);
};

/**
 * The answer of a checked expression, or an `ExpressionError`: never a coerced
 * value. An absent value reads as `null`, which only `is_null` accepts.
 */
export const evaluate: Evaluate = ({ expression, scope }) => {
  const node = readNode(expression);
  if (node.type === 'literal') return node.value;
  if (node.type === 'var') return readPath({ path: node.path, scope });
  if (node.type === 'unknown') throw unknownOperator();
  if (node.type === 'list') {
    return node.items.map((item) => {
      return evaluate({ expression: item, scope });
    });
  }
  if (!Array.isArray(node.args)) throw mismatch('a list of arguments');
  const call = { operator: node.operator, args: node.args, scope, evaluate };
  if (isIterator(node.operator)) return evaluateIterator(call);
  if (!Object.hasOwn(OPERATORS, node.operator)) return evaluateLazy(call);
  return OPERATORS[node.operator].apply(
    node.args.map((expression) => {
      return evaluate({ expression, scope });
    })
  );
};

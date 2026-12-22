import { isJsonObject, type JsonValue } from '../json';
import { OPERATORS } from './operators';

/** Every observed list fits; a longer list fails instead of outrunning the cost. */
export const MAX_ITERATED_ITEMS = 256;

/** Evaluated only as far as the answer needs, so they own their arguments. */
const LAZY_ARITY: Record<string, { min: number; max?: number }> = {
  if: { min: 3, max: 3 },
  and: { min: 1 },
  or: { min: 1 },
};

const ITERATORS = ['filter', 'map', 'some', 'all'];

export const isIterator = (operator: string): boolean => {
  return ITERATORS.includes(operator);
};

export const arityOf = (
  operator: string
): { min: number; max?: number } | undefined => {
  if (isIterator(operator)) return { min: 2, max: 2 };
  if (Object.hasOwn(LAZY_ARITY, operator)) return LAZY_ARITY[operator];
  if (Object.hasOwn(OPERATORS, operator)) return OPERATORS[operator];
  return undefined;
};

type ExpressionNode =
  | { type: 'literal'; value: null | boolean | number | string }
  | { type: 'list'; items: JsonValue[] }
  | { type: 'var'; path: JsonValue }
  | { type: 'call'; operator: string; args: JsonValue }
  | { type: 'unknown' };

/** The one reading of an expression, shared by its check and its evaluation. */
export const readNode = (expression: JsonValue): ExpressionNode => {
  if (Array.isArray(expression)) return { type: 'list', items: expression };
  if (!isJsonObject(expression)) return { type: 'literal', value: expression };
  const operators = Object.keys(expression);
  if (operators.length !== 1) return { type: 'unknown' };
  const [operator] = operators;
  if (operator === 'var') return { type: 'var', path: expression.var };
  if (!arityOf(operator)) return { type: 'unknown' };
  return { type: 'call', operator, args: expression[operator] };
};

import { isJsonObject, isText, type JsonValue } from '../json';
import { OPERATORS } from './operators';

/** Evaluated only as far as the answer needs, so they own their arguments. */
const LAZY_ARITY: Record<string, { min: number; max?: number }> = {
  if: { min: 3, max: 3 },
  and: { min: 1 },
  or: { min: 1 },
};

/** Evaluates its body for each item, which a cost has to count. */
export const isIterator = (operator: string): boolean => {
  return operator === 'filter';
};

const arityOf = (
  operator: string
): { min: number; max?: number } | undefined => {
  if (isIterator(operator)) return { min: 2, max: 2 };
  if (Object.hasOwn(LAZY_ARITY, operator)) return LAZY_ARITY[operator];
  if (Object.hasOwn(OPERATORS, operator)) return OPERATORS[operator];
  return undefined;
};

/** Why something is not an expression, whatever the values are. */
export type SyntaxRefusal = {
  code: 'bad_arity' | 'bad_literal' | 'unknown_operator';
  message: string;
};

type ExpressionNode =
  | { type: 'literal'; value: null | boolean | number | string }
  | { type: 'list'; items: JsonValue[] }
  | { type: 'var'; path: JsonValue }
  | { type: 'call'; operator: string; args: JsonValue[] }
  | { type: 'refused'; refusal: SyntaxRefusal };

const refused = (refusal: SyntaxRefusal): ExpressionNode => {
  return { type: 'refused', refusal };
};

const readCall = (args: {
  operator: string;
  args: JsonValue;
}): ExpressionNode => {
  const { operator, args: list } = args;
  const arity = arityOf(operator);
  if (!arity) {
    return refused({
      code: 'unknown_operator',
      message: 'an object must be exactly one known operator',
    });
  }
  const { min, max = Number.POSITIVE_INFINITY } = arity;
  if (!Array.isArray(list) || list.length < min || list.length > max) {
    return refused({
      code: 'bad_arity',
      message: `${operator} has the wrong arguments`,
    });
  }
  return { type: 'call', operator, args: list };
};

/** Each visit reads the whole text, so its length is part of the cost. */
const MAX_LITERAL_LENGTH = 4096;

const isWritable = (value: null | boolean | number | string): boolean => {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return true;
  return value.length <= MAX_LITERAL_LENGTH && isText(value);
};

/**
 * The one reading of an expression. Its check and its evaluation share it, so
 * neither accepts a form the other refuses.
 */
export const readNode = (expression: JsonValue): ExpressionNode => {
  if (Array.isArray(expression)) return { type: 'list', items: expression };
  if (!isJsonObject(expression)) {
    if (!isWritable(expression)) {
      return refused({
        code: 'bad_literal',
        message: `a number must be finite, and a text well formed and at most ${MAX_LITERAL_LENGTH} characters`,
      });
    }
    return { type: 'literal', value: expression };
  }
  const [operator, ...others] = Object.keys(expression);
  if (operator === undefined || others.length > 0) {
    return readCall({ operator: '', args: null });
  }
  if (operator === 'var') return { type: 'var', path: expression.var };
  return readCall({ operator, args: expression[operator] });
};

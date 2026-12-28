import type { ExpressionProblem } from '../expr/check';
import { type JsonValue, measureJson } from '../json';

export type KindProblem = {
  code:
    | ExpressionProblem['code']
    | 'bad_action'
    | 'bad_deadline'
    | 'bad_format'
    | 'bad_now'
    | 'bad_role'
    | 'bad_rows'
    | 'bad_settle'
    | 'handler_missing'
    | 'needs_missing'
    | 'no_exit'
    | 'not_canonical'
    | 'repeated_id'
    | 'reserved'
    | 'too_costly'
    | 'too_large'
    | 'undeclared';
  /** A JSON Pointer in the kind; inside an expression, `/operator/argument`. */
  at: string;
  message: string;
};

/** Why a document is not read at all, if it is not. */
export const sizeProblem = (args: {
  value: JsonValue;
  what: string;
  max: number;
}) => {
  const { value, what, max } = args;
  const size = measureJson(value);
  if ('error' in size) {
    return { code: 'not_canonical' as const, at: '', message: size.error };
  }
  if (size.bytes <= max) return undefined;
  const message = `a ${what} has at most ${max} bytes`;
  return { code: 'too_large' as const, at: '', message };
};

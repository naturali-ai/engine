import type { ExpressionProblem } from '../expr/check';

export type KindProblem = {
  code:
    | ExpressionProblem['code']
    | 'bad_action'
    | 'bad_clock'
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

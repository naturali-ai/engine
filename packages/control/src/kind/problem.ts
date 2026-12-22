import type { ExpressionProblem } from '../expr/check';

export type KindProblem = {
  code:
    | ExpressionProblem['code']
    | 'bad_action'
    | 'bad_clock'
    | 'bad_format'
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
  /** Where in the kind, as a JSON Pointer; an expression continues it. */
  at: string;
  message: string;
};

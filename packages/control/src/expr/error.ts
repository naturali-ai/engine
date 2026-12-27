/** Why something is not an expression, whatever the values are. */
export type SyntaxRefusal = {
  code: 'bad_arity' | 'bad_literal' | 'unknown_operator';
  message: string;
};

type ExpressionErrorReason =
  | SyntaxRefusal['code']
  | 'list_too_long'
  | 'missing_key'
  | 'not_canonical'
  | 'not_finite'
  | 'null_compared'
  | 'type_mismatch';

/** An expression that has no answer for these values. It never coerces one. */
export class ExpressionError extends Error {
  readonly reason: ExpressionErrorReason;

  constructor(args: { reason: ExpressionErrorReason; message: string }) {
    super(args.message);
    this.name = 'ExpressionError';
    this.reason = args.reason;
  }
}

export const mismatch = (expected: string): ExpressionError => {
  return new ExpressionError({
    reason: 'type_mismatch',
    message: `expected ${expected}`,
  });
};

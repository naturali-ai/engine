import { ExpressionError } from '../expr/error';
import type { CoreReason } from '../kind/machine';

type FailureReason = Exclude<CoreReason, 'closed' | 'stopped'>;

/** The status of a decision that the data made impossible. */
export const FAILED = 'CONTROL_INVALID';

/**
 * The data gives no decision. It becomes a record, and never reaches the host.
 */
export class DataFailure extends Error {
  readonly reason: FailureReason;

  readonly rule_id: string | null;

  constructor(args: { reason: FailureReason; rule_id?: string | null }) {
    super(args.reason);
    this.name = 'DataFailure';
    this.reason = args.reason;
    this.rule_id = args.rule_id ?? null;
  }
}

/** Runs what a rule states, and names the rule in the failure. */
export const attempt = <T>(args: {
  rule_id: string | null;
  run: () => T;
}): T => {
  const { rule_id, run } = args;
  try {
    return run();
  } catch (error) {
    if (error instanceof DataFailure) {
      throw new DataFailure({ rule_id, reason: error.reason });
    }
    if (!(error instanceof ExpressionError)) throw error;
    throw new DataFailure({ rule_id, reason: 'evaluation_failed' });
  }
};

/** What the data gives, or `null` where it gives nothing. */
export const orNone = <T>(run: () => T): T | null => {
  try {
    return attempt({ rule_id: null, run });
  } catch (error) {
    if (!(error instanceof DataFailure)) throw error;
    return null;
  }
};

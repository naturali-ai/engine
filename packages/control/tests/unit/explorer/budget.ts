import type { JsonObject, StepResult } from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

/**
 * The attempts spent, counted apart from the supervision, and what is wrong with
 * those it remembers. All are back once it is well, or a person decides; to
 * settle an action as `cancelled` is neither.
 */
export const budgetAfter = (args: {
  spent: number;
  event: SupervisionEvent;
  result: StepResult;
  /** The reasons that spend one, and those that give them all back. */
  spends: string[];
  restores: string[];
}): { spent: number; miscounted: string | null } => {
  const { event, result, spends, restores } = args;
  const { reason } = result.record.decision;
  const { outcome } = Object(event.input) as JsonObject;
  const isWhole = restores.includes(reason) && outcome !== 'cancelled';
  const before = isWhole ? 0 : args.spent;
  const spent = before + (spends.includes(reason) ? 1 : 0);
  const isCounted = result.supervision.memory.attempts === spent;
  return { spent, miscounted: isCounted ? null : 'miscounts the attempts' };
};

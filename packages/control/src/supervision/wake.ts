import { evaluate } from '../expr/evaluate';
import { comparedWithNow } from '../expr/reads';
import { canonicalJson, type JsonObject, type JsonValue } from '../json';
import { clockActions, clockOf, clockReads } from '../kind/clock';
import type { Kind } from '../kind/types';
import { addSeconds, isCanonicalTime } from '../time';
import { type Decision, dueAt } from './decide';
import { attempt, DataFailure, FAILED } from './failure';
import { earliest, type ResolvedInput } from './inputs';
import type { Supervision } from './types';

/**
 * `null` for what is no time, or fails: what would mend it wakes the
 * supervision.
 */
const timeOf = (expression: JsonValue, scope: JsonObject): string | null => {
  try {
    const value = attempt({
      rule_id: null,
      run: () => {
        return evaluate({ expression, scope });
      },
    });
    return isCanonicalTime(value) ? value : null;
  } catch (error) {
    if (!(error instanceof DataFailure)) throw error;
    return null;
  }
};

/**
 * When time alone may change what the supervision decides, or `null` for never;
 * at least a second from now. Where the memory stays, each is a time still to
 * come that does not move with `now`, so the same is asked a finite number of times.
 */
export const wakeAt = (args: {
  kind: Kind;
  /** As it was before the decision. */
  supervision: Supervision;
  decision: Decision;
  inputs: ResolvedInput[];
  scope: JsonObject;
  now: string;
}): string | null => {
  const { kind, supervision, decision, inputs, scope, now } = args;
  const { config, memory: before } = supervision;
  const { status, memory } = decision;
  const clock = clockOf(kind);
  if (clock === undefined) return null;
  const soon = addSeconds({ time: now, seconds: 1 }) ?? now;
  if (canonicalJson(before) !== canonicalJson(memory)) return soon;
  const { state } = memory;
  const read = clockReads({ kind, state, clock }).map(({ expression }) => {
    return expression;
  });
  const acted = status === FAILED ? clockActions({ kind, state, clock }) : [];
  const compared = [...read, ...acted]
    .flatMap((expression) => {
      return comparedWithNow(expression).times;
    })
    .map((expression) => {
      return timeOf(expression, scope);
    })
    // At the very time, `now > time` is still false.
    .filter((time) => {
      return time !== null && time >= now;
    });
  const first = earliest([
    dueAt({ kind, config, memory }),
    ...inputs
      .filter(({ status }) => {
        return status === 'ok';
      })
      .map(({ deadline }) => {
        return deadline;
      }),
    ...inputs.map(({ arrives }) => {
      return arrives;
    }),
    ...compared,
  ]);
  return first !== null && first < soon ? soon : first;
};

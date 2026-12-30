import { evaluate } from '../expr/evaluate';
import { comparedWithNow } from '../expr/reads';
import { canonicalJson, type JsonObject, type JsonValue } from '../json';
import { clockActions, clockReads } from '../kind/clock';
import type { Kind } from '../kind/types';
import { addSeconds, isCanonicalTime } from '../time';
import { type Decision, dueAt } from './decide';
import { FAILED, orNone } from './failure';
import { earliest, type ResolvedInput } from './inputs';
import type { Supervision } from './types';

/**
 * `null` for what is no time, or fails: what would mend it wakes the
 * supervision.
 */
const timeOf = (expression: JsonValue, scope: JsonObject): string | null => {
  const value = orNone(() => {
    return evaluate({ expression, scope });
  });
  return isCanonicalTime(value) ? value : null;
};

/** The next time a clock is sent. No time can be written past the year 9999. */
export const soonAfter = (time: string): string => {
  return addSeconds({ time, seconds: 1 }) ?? time;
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
  const soon = soonAfter(now);
  if (canonicalJson(before) !== canonicalJson(memory)) return soon;
  const { state } = memory;
  const read = clockReads({ kind, state }).map(({ expression }) => {
    return expression;
  });
  const acted = status === FAILED ? clockActions({ kind, state }) : [];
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
    ...inputs.flatMap((input) => {
      // What is invalid expires as what is ok does.
      const expires = ['invalid', 'ok'].includes(input.status);
      return [input.arrives, expires ? input.deadline : null];
    }),
    ...compared,
  ]);
  return first !== null && first < soon ? soon : first;
};

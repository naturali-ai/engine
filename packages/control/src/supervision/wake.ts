import { evaluate } from '../expr/evaluate';
import { comparedWithNow } from '../expr/reads';
import { canonicalJson, type JsonObject, type JsonValue } from '../json';
import { clockOf, clockReads } from '../kind/clock';
import type { Kind } from '../kind/types';
import { addSeconds, isCanonicalTime } from '../time';
import { dueAt } from './decide';
import { attempt, DataFailure } from './failure';
import { earliest, type ResolvedInput } from './inputs';
import type { Memory } from './types';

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
 * When time alone may change what the supervision decides, or `null` for never.
 */
export const wakeAt = (args: {
  kind: Kind;
  config: JsonObject;
  before: Memory;
  memory: Memory;
  inputs: ResolvedInput[];
  scope: JsonObject;
  now: string;
}): string | null => {
  const { kind, config, before, memory, inputs, scope, now } = args;
  const clock = clockOf(kind);
  if (clock === undefined) return null;
  const soon = addSeconds({ time: now, seconds: 1 }) ?? now;
  if (canonicalJson(before) !== canonicalJson(memory)) return soon;
  const { state } = memory;
  const compared = clockReads({ kind, state, clock })
    .flatMap(({ expression }) => {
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

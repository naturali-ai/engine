import { evaluate } from '../expr/evaluate';
import { asBoolean } from '../expr/operators';
import {
  canonicalKeys,
  type JsonObject,
  type JsonValue,
  measureJson,
} from '../json';
import { handlerIn, own } from '../kind/machine';
import type { Confirm, Kind, Outcome, Row, State } from '../kind/types';
import { compileSchema } from '../schema';
import { addSeconds } from '../time';
import { attempt, DataFailure } from './failure';
import type { Memory, Supervision } from './types';

const MAX_ACTION_BYTES = 16 * 1024;

export type Decision = {
  status: string;
  reason: string;
  rule_id: string | null;
  effect: 'acts' | 'confirms' | 'keeps' | 'settles';
  action: JsonObject | null;
  memory: Memory;
};

type Deciding = {
  kind: Kind;
  supervision: Supervision;
  type: string;
  /** What every expression of the state reads. */
  scope: JsonObject;
  now: string;
  isStopped: boolean;
};

/** When the state ends by itself, or `null` if it has no timeout. */
export const dueAt = (args: {
  kind: Kind;
  config: JsonObject;
  memory: Memory;
}): string | null => {
  const { kind, config, memory } = args;
  const { timeout } = kind.machine.states[memory.state];
  if (!timeout) return null;
  const seconds = evaluate({ expression: timeout.after, scope: { config } });
  const due =
    typeof seconds === 'number'
      ? addSeconds({ time: memory.entered_at, seconds })
      : undefined;
  if (due === undefined) throw new RangeError('the config was not validated');
  return due;
};

const firstTrue = <T extends { id: string; when: JsonValue }>(
  rows: T[] | undefined,
  scope: JsonObject
): T | undefined => {
  return rows?.find(({ id: rule_id, when }) => {
    return attempt({
      rule_id,
      run: () => {
        return asBoolean(evaluate({ expression: when, scope }));
      },
    });
  });
};

/** The first to fail is the reason, so two spellings of a kind fail the same. */
const evaluateMap = (map: JsonObject, scope: JsonObject): JsonObject => {
  return Object.fromEntries(
    canonicalKeys(map).map((key) => {
      return [key, evaluate({ expression: map[key], scope })];
    })
  );
};

const actionOf = (row: Row, scope: JsonObject): JsonObject | null => {
  if (!row.action) return null;
  const action = evaluateMap(row.action, scope);
  const size = measureJson(action);
  if ('error' in size || size.bytes > MAX_ACTION_BYTES) {
    throw new DataFailure({ reason: 'action_too_large' });
  }
  return action;
};

const checkMemory = (kind: Kind, memory: JsonObject): void => {
  const { schema, max_bytes } = kind.memory;
  const size = measureJson(memory);
  if ('error' in size || size.bytes > max_bytes) {
    throw new DataFailure({ reason: 'memory_too_large' });
  }
  if (compileSchema(schema)(memory).mismatches.length > 0) {
    throw new DataFailure({ reason: 'memory_invalid' });
  }
};

const remember = (args: {
  deciding: Deciding;
  outcome: Outcome;
  effect: Decision['effect'];
  set?: JsonObject;
}): Memory => {
  const { deciding, outcome, effect, set } = args;
  const { kind, supervision, now } = deciding;
  const { state, entered_at, open_action, ...declared } = supervision.memory;
  const next = { ...declared, ...set };
  if (set) checkMemory(kind, next);
  const to = outcome.to ?? state;
  const openAfter = {
    acts: supervision.generation + 1,
    confirms: 0,
    keeps: open_action,
    settles: 0,
  };
  return {
    ...next,
    state: to,
    entered_at: to === state ? entered_at : now,
    open_action: openAfter[effect],
  };
};

const decideAs = (args: {
  deciding: Deciding;
  outcome: Outcome;
  rule_id?: string;
  effect?: Decision['effect'];
}): Decision => {
  const { deciding, outcome, rule_id = null, effect = 'keeps' } = args;
  const { status, reason } = outcome;
  const memory = remember({ deciding, outcome, effect });
  return { status, reason, rule_id, effect, action: null, memory };
};

const decideRow = (deciding: Deciding, row: Row): Decision => {
  const { status, reason, id: rule_id } = row;
  const { scope, isStopped, supervision } = deciding;
  if (row.action && isStopped) {
    return {
      status: 'HELD',
      reason: 'stopped',
      rule_id,
      effect: 'keeps',
      action: null,
      memory: supervision.memory,
    };
  }
  return attempt({
    rule_id,
    run: () => {
      const action = actionOf(row, scope);
      const closes = row.settle ? 'settles' : 'keeps';
      const effect = action ? 'acts' : closes;
      const set = row.set && evaluateMap(row.set, scope);
      const memory = remember({ deciding, outcome: row, effect, set });
      return { status, reason, rule_id, effect, action, memory };
    },
  });
};

const decideTimeout = (deciding: Deciding, state: State): Decision | null => {
  const { kind, supervision, now } = deciding;
  if (!state.timeout) return null;
  const due = dueAt({
    kind,
    config: supervision.config,
    memory: supervision.memory,
  });
  if (due === null || now < due) return null;
  return decideAs({ deciding, outcome: state.timeout });
};

/**
 * The evidence that is true. Evidence that fails decides nothing before the
 * deadline, and cannot hide it: a deadline never acts, it asks a person.
 */
const proofOf = (args: {
  deciding: Deciding;
  state: State;
  isEnded: boolean;
}): Confirm | undefined => {
  const { deciding, state, isEnded } = args;
  try {
    return firstTrue(own(state.confirm, deciding.type), deciding.scope);
  } catch (error) {
    if (isEnded && error instanceof DataFailure) return undefined;
    throw error;
  }
};

const isMissing = (scope: JsonObject, name: string): boolean => {
  const expression = { '!=': [{ var: `inputs.${name}.status` }, 'ok'] };
  return asBoolean(evaluate({ expression, scope }));
};

/**
 * What the event decides: evidence, then the deadline, then what the handler
 * needs, refuses and states. The first that answers is the decision.
 */
export const decide = (deciding: Deciding): Decision => {
  const { kind, supervision, type, scope } = deciding;
  const { state: name } = supervision.memory;
  const state = kind.machine.states[name];
  const placed = handlerIn({ kind, state: name, event: type });
  if (!placed) throw new RangeError(`the kind declares no event "${type}"`);
  const { needs = [], on_missing, refuse, rows } = placed.handler;

  const ended = decideTimeout(deciding, state);
  const proof = proofOf({ deciding, state, isEnded: ended !== null });
  if (proof) {
    const { id: rule_id } = proof;
    return decideAs({ deciding, outcome: proof, rule_id, effect: 'confirms' });
  }
  if (ended) return ended;
  const lacks = attempt({
    rule_id: null,
    run: () => {
      return needs.some((input) => {
        return isMissing(scope, input);
      });
    },
  });
  if (lacks && on_missing) return decideAs({ deciding, outcome: on_missing });
  const refusal = firstTrue(refuse, scope);
  if (refusal) {
    const { id: rule_id, reason } = refusal;
    return decideAs({ deciding, outcome: { status: 'WAIT', reason }, rule_id });
  }
  const row = firstTrue(rows, scope);
  if (!row) throw new RangeError('a published handler ends in `when: true`');
  return decideRow(deciding, row);
};

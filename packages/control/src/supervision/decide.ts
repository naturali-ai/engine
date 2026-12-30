import { evaluate } from '../expr/evaluate';
import { asBoolean } from '../expr/operators';
import {
  canonicalKeys,
  type JsonObject,
  type JsonValue,
  measureJson,
} from '../json';
import { CLOSE } from '../kind/authorize';
import { secondsOf } from '../kind/deadline';
import {
  CLOCK,
  effectOf,
  exitsOf,
  FAILURES,
  handlerIn,
  type Ruling,
  waysIn,
} from '../kind/machine';
import type { Confirm, Effect, Kind, Outcome, Row, State } from '../kind/types';
import { compileSchema } from '../schema';
import { addSeconds, isCanonicalTime } from '../time';
import { attempt, DataFailure, FAILED } from './failure';
import type { SupervisionRecord } from './record';
import type { Memory, Supervision } from './types';

const MAX_ACTION_BYTES = 16 * 1024;

export type Decision = Pick<
  SupervisionRecord['decision'],
  'effect' | 'reason' | 'rule_id' | 'status'
> & {
  action: JsonObject | null;
  /** What the row says the action is good until. */
  until: string | null;
  memory: Memory;
};

/** A decision that leaves the supervision as it was. */
export const keeping = (
  { memory }: Supervision,
  said: Ruling & Pick<Decision, 'rule_id'>
): Decision => {
  return { ...said, effect: 'keeps', action: null, until: null, memory };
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
  const seconds = secondsOf(timeout.after, config);
  const due = addSeconds({ time: memory.entered_at, seconds });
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

const untilOf = (row: Row, scope: JsonObject): string | null => {
  if (!row.action) return null;
  const until = evaluate({ expression: row.until ?? null, scope });
  if (until === null || isCanonicalTime(until)) return until;
  throw new DataFailure({ reason: 'evaluation_failed' });
};

const checkMemory = (kind: Kind, memory: JsonObject): void => {
  // A schema lets in a text that has no canonical JSON.
  if (
    'error' in measureJson(memory) ||
    compileSchema(kind.memory.schema)(memory).mismatches.length > 0
  ) {
    throw new DataFailure({ reason: 'memory_invalid' });
  }
};

const remember = (args: {
  deciding: Deciding;
  outcome: Outcome;
  effect: Effect;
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
  effect?: Effect;
}): Decision => {
  const { deciding, outcome, rule_id = null, effect = 'keeps' } = args;
  const { status, reason } = outcome;
  const memory = remember({ deciding, outcome, effect });
  const action = null;
  return { status, reason, rule_id, effect, action, until: null, memory };
};

const decideRow = (deciding: Deciding, row: Row): Decision => {
  const { status, reason, id: rule_id } = row;
  const { scope, isStopped, supervision } = deciding;
  if (row.action && isStopped) {
    const said = { status: 'HELD', reason: 'stopped', rule_id } as const;
    return keeping(supervision, said);
  }
  return attempt({
    rule_id,
    run: () => {
      const action = actionOf(row, scope);
      const until = untilOf(row, scope);
      const effect = effectOf(row);
      const set = row.set && evaluateMap(row.set, scope);
      const memory = remember({ deciding, outcome: row, effect, set });
      return { status, reason, rule_id, effect, action, until, memory };
    },
  });
};

const decideTimeout = (deciding: Deciding, state: State): Decision | null => {
  const { kind, supervision, now } = deciding;
  if (!state.timeout) return null;
  const { config, memory } = supervision;
  const due = dueAt({ kind, config, memory });
  if (due === null || now < due) return null;
  return decideAs({ deciding, outcome: state.timeout });
};

/**
 * The clock looks for evidence, and once the deadline is due any event does, or
 * who comes first would decide. Evidence that fails cannot hide the deadline.
 */
const proofOf = (args: {
  deciding: Deciding;
  state: State;
  isDue: boolean;
}): Confirm | undefined => {
  const { deciding, state, isDue } = args;
  const { type, scope } = deciding;
  if (!isDue && type !== CLOCK) return undefined;
  try {
    return firstTrue(state.confirm, scope);
  } catch (error) {
    if (isDue && error instanceof DataFailure) return undefined;
    throw error;
  }
};

/**
 * What the event decides: evidence, then the deadline, then what the handler
 * needs and states. The first that answers is the decision.
 */
export const decide = (deciding: Deciding): Decision => {
  const { kind, supervision, type, scope } = deciding;
  const { state: name } = supervision.memory;
  const state = kind.machine.states[name];
  const placed = handlerIn({ kind, state: name, event: type });
  if (!placed) throw new RangeError(`the kind declares no event "${type}"`);
  const { needs = [], on_missing, rows } = placed.handler;

  const ended = decideTimeout(deciding, state);
  const proof = proofOf({ deciding, state, isDue: ended !== null });
  if (proof) {
    const { id: rule_id } = proof;
    const isOpen = supervision.memory.open_action !== 0;
    const effect = isOpen ? 'confirms' : 'keeps';
    return decideAs({ deciding, outcome: proof, rule_id, effect });
  }
  if (ended) return ended;
  const [lacking] = attempt({
    rule_id: null,
    run: () => {
      // All are read, in one order: which one fails never depends on the list.
      return [...needs].sort().filter((input) => {
        const expression = { '!=': [{ var: `inputs.${input}.status` }, 'ok'] };
        return asBoolean(evaluate({ expression, scope }));
      });
    },
  });
  if (lacking && on_missing) return decideAs({ deciding, outcome: on_missing });
  const row = firstTrue(rows, scope);
  if (!row) throw new RangeError('a published handler ends in `when: true`');
  return decideRow(deciding, row);
};

/**
 * All that the clear text may say of a decision, by some values or by others:
 * what `decide` answers is one of them.
 */
export const decisionsAt = (args: {
  kind: Kind;
  state: string;
  event: string;
  isStopped: boolean;
}) => {
  const { kind, state, event, isStopped } = args;
  const kept = { effect: 'keeps', rule_id: null, state_to: state } as const;
  if (event === CLOSE) return [{ ...kept, status: 'CLOSED', reason: 'closed' }];
  const placed = handlerIn(args);
  if (!placed) return [];
  const { timeout } = kind.machine.states[state];
  // Until a deadline is due, only the clock looks for evidence.
  const exits = timeout || event === CLOCK ? exitsOf(kind, state) : [];
  return [...exits, ...waysIn(placed)].flatMap(
    ({ outcome, rule_id, effect }) => {
      const { status, reason, to: state_to = state } = outcome;
      const said = { status, reason, rule_id, effect, state_to };
      if (outcome === timeout) return [said];
      const held = { ...kept, status: 'HELD', reason: 'stopped', rule_id };
      return [
        effect === 'acts' && isStopped ? held : said,
        // With no action open, evidence confirms none.
        ...(effect === 'confirms' ? [{ ...said, effect: kept.effect }] : []),
        ...FAILURES.map((failure) => {
          return { ...kept, status: FAILED, reason: failure, rule_id };
        }),
      ];
    }
  );
};

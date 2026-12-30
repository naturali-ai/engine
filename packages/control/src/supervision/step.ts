import { commit, digest, requireSalt } from '../digest';
import {
  isJsonObject,
  isText,
  type JsonObject,
  type JsonValue,
  measureJson,
} from '../json';
import { CLOSE, isEntitled } from '../kind/authorize';
import { validateConfig } from '../kind/config';
import { CLOCK, own } from '../kind/machine';
import { EVALUATOR, type Kind } from '../kind/types';
import { validateKind } from '../kind/validate';
import { compileSchema, type Mismatch } from '../schema';
import { requireTimes } from '../time';
import { decide, type Decision, dueAt, keeping } from './decide';
import { DataFailure, FAILED } from './failure';
import {
  earliest,
  type ResolvedInput,
  resolveInputs,
  scopeOf,
  scopeOfInputs,
} from './inputs';
import {
  afterRecord,
  type Salts,
  type SupervisionRecord,
  writeRecord,
} from './record';
import { readRequest, type Request } from './shapes';
import type {
  AuditedSupervision,
  Committed,
  Evidence,
  Observation,
  Supervision,
} from './types';
import { wakeAt } from './wake';

const MAX_INPUT_BYTES = 16 * 1024;

const MAX_ID_LENGTH = 256;

/** Digesting takes longer than deciding, and a published kind never changes. */
const digests = new WeakMap<Kind, string>();

const digestOf = (kind: Kind): string => {
  const known = digests.get(kind) ?? digest(kind);
  digests.set(kind, known);
  return known;
};

export const requireKind = (document: JsonValue): Kind => {
  const { kind, problems } = validateKind(document);
  if (kind) return kind;
  const [{ at, message }] = problems;
  throw new RangeError(`the kind: ${at} ${message}`);
};

type Opening = Pick<Supervision, 'created_at' | 'supervision_id'> & {
  creator: Committed;
};

/** A new supervision, as far as the commitment of its config tells. */
export const openCommitted = (
  args: Opening & { kind: Kind; config_commitment: string }
): AuditedSupervision => {
  const { supervision_id, kind, config_commitment, creator, created_at } = args;
  requireTimes([created_at]);
  const kind_digest = digestOf(kind);
  const opened = { supervision_id, created_at, kind_digest, config_commitment };
  return {
    ...opened,
    generation: 0,
    // The genesis, which the first record follows.
    head: digest({ ...opened, evaluator: kind.evaluator, creator }),
    memory: {
      state: kind.machine.initial,
      entered_at: created_at,
      open_action: 0,
    },
    evaluated_at: created_at,
    closed: false,
    last_action: null,
    last_settle: null,
  };
};

/**
 * A new supervision. It throws for a kind or a config that `validateKind` or
 * `validateConfig` refuses, so a step need not ask again. Whether the config lets
 * the creator open it is for the host to ask, with `authorize` of a `close`.
 */
export const openSupervision = (
  args: Opening & {
    kind: JsonValue;
    config: JsonValue;
    config_salt: Uint8Array;
  }
): { kind: Kind; supervision: Supervision } => {
  const { config, config_salt: salt } = args;
  requireTimes([args.created_at]);
  const kind = requireKind(args.kind);
  const start = validateConfig({ kind, config });
  if (!start.memory || !isJsonObject(config)) {
    const { at, message } = { ...start.problems[0] };
    throw new RangeError(`the config: ${at} ${message}`);
  }
  const config_commitment = commit({ value: config, salt });
  const opened = openCommitted({ ...args, kind, config_commitment });
  const memory = { ...start.memory, ...opened.memory };
  return { kind, supervision: { ...opened, config, memory } };
};

const isEventId = (id: string): boolean => {
  return id !== '' && [...id].length <= MAX_ID_LENGTH && isText(id);
};

const inputProblems = (schema: JsonObject, input: JsonValue): Mismatch[] => {
  const size = measureJson(input);
  if ('error' in size) return [{ at: '', message: size.error }];
  if (size.bytes > MAX_INPUT_BYTES) {
    const message = `an input has at most ${MAX_INPUT_BYTES} bytes`;
    return [{ at: '', message }];
  }
  return compileSchema(schema)(input).mismatches;
};

const requireEvaluator = ({ evaluator }: Kind): void => {
  if (evaluator === EVALUATOR) return;
  throw new RangeError(`only ${EVALUATOR} is decided here`);
};

/** Why an event is no request to this kind, so it leaves no record. */
export const eventProblems = (args: {
  kind: Kind;
  id: string | null;
  type: string;
  input: JsonValue;
}): Mismatch[] => {
  const { kind, id, type, input } = args;
  requireEvaluator(kind);
  const event = own(kind.events, type);
  if (id !== null && !isEventId(id)) {
    const message = `the id of an event is text of 1 to ${MAX_ID_LENGTH} characters`;
    return [{ at: '', message }];
  }
  if (!event && type !== CLOSE && type !== CLOCK) {
    return [{ at: '', message: `the kind declares no event "${type}"` }];
  }
  if (event?.input) return inputProblems(event.input, input);
  if (input === null) return [];
  return [{ at: '', message: `"${type}" takes no input` }];
};

type StepArgs = Request & {
  kind: Kind;
  supervision: Supervision;
  now: string;
  salts: Salts;
};

export type StepResult = {
  record: SupervisionRecord;
  action: JsonObject | null;
  /** The supervision for the next step, with the memory after this one. */
  supervision: Supervision;
};

const requireRequest = (args: StepArgs): void => {
  const { event, candidates, seen, stop } = args;
  const request = { event, candidates, seen, stop };
  const [mismatch] = readRequest(request).mismatches;
  const [problem] = mismatch
    ? [mismatch]
    : eventProblems({ ...args, ...event });
  if (problem) throw new RangeError(`${problem.at} ${problem.message}`.trim());
};

/** Each is one the audit would refuse. */
const requireTurn = (args: StepArgs): void => {
  const { kind, supervision, event, now } = args;
  const { config, memory, closed, evaluated_at, kind_digest } = supervision;
  const isLoose = event.type === CLOSE && memory.open_action !== 0;
  const refusals: [boolean, string][] = [
    [digestOf(kind) !== kind_digest, 'the supervision is of another kind'],
    [closed, 'the supervision is closed'],
    [now < evaluated_at, 'the time is before the last decision'],
    [!isEntitled({ kind, config, ...event }), 'the sender has no role for it'],
    [isLoose, 'a supervision with an open action cannot be closed'],
  ];
  for (const [isRefused, message] of refusals) {
    if (isRefused) throw new RangeError(message);
  }
};

/** Of one stream, only what comes after a reading takes it back. */
const isTakenBack = (reading: Observation, by: Evidence): boolean => {
  const { observation_id, stream_seq } = reading;
  return by.observation_id !== observation_id && by.stream_seq > stream_seq;
};

const requireReadings = ({ candidates, seen }: StepArgs): void => {
  for (const [name, observations] of Object.entries(candidates)) {
    const refuse = (what: string): never => {
      throw new RangeError(`the input "${name}" has ${what}`);
    };
    const streams = new Set(
      observations.map(({ stream_id }) => {
        return stream_id;
      })
    );
    if (streams.size < observations.length) refuse('two readings of a stream');
    for (const reading of observations) {
      const { stream_id, stream_seq } = reading;
      const { observed_at, recorded_at, valid_until, withdrawn_by } = reading;
      const last = withdrawn_by?.stream_seq ?? stream_seq;
      requireTimes([observed_at, recorded_at, valid_until]);
      // `seen` may lack a stream: a host watches only so many.
      if (last > (own(seen, stream_id) ?? last)) {
        refuse('a reading past what was seen of its stream');
      }
      if (withdrawn_by && !isTakenBack(reading, withdrawn_by)) {
        refuse('a reading withdrawn before it was made');
      }
    }
  }
};

const evaluateEvent = (
  args: StepArgs & { inputs: ResolvedInput[] }
): { decision: Decision; wake_at: string | null } => {
  const { kind, supervision, event, stop, now, inputs } = args;
  if (event.type === CLOSE) {
    const said = { status: 'CLOSED', reason: 'closed', rule_id: null } as const;
    return { decision: keeping(supervision, said), wake_at: null };
  }
  const { type } = event;
  const scope = { ...scopeOf(args), inputs: scopeOfInputs(inputs), now };
  const isStopped = stop !== null;
  const decisionOf = (): Decision => {
    try {
      return decide({ kind, supervision, type, scope, now, isStopped });
    } catch (error) {
      if (!(error instanceof DataFailure)) throw error;
      const { reason, rule_id } = error;
      return keeping(supervision, { status: FAILED, reason, rule_id });
    }
  };
  const decision = decisionOf();
  const wake_at = wakeAt({ kind, supervision, decision, inputs, scope, now });
  return { decision, wake_at };
};

/**
 * One event, one decision, one record. It reads no clock and writes nothing: a
 * preview is the same call whose answer is thrown away. What the data makes
 * impossible is a `CONTROL_INVALID` record; it throws only for a request the
 * host should have refused.
 */
export const step = (args: StepArgs): StepResult => {
  const { kind, supervision, now, salts } = args;
  requireTimes([now]);
  for (const salt of Object.values(salts)) requireSalt(salt);
  requireRequest(args);
  requireTurn(args);
  requireReadings(args);
  const inputs = resolveInputs(args);
  const { decision, wake_at } = evaluateEvent({ ...args, inputs });
  const { action, until, memory, ...decided } = decision;
  const meaning = kind.machine.states[memory.state].meaning;
  const { config } = supervision;
  const action_until =
    action && earliest([until, dueAt({ kind, config, memory })]);
  const record = writeRecord({
    ...args,
    inputs,
    decision: { ...decided, meaning, action_until, wake_at },
    action,
    memory,
  });
  const after = afterRecord({ supervision, record, memory });
  return { record, action, supervision: after };
};

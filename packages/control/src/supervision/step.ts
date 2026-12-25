import { commit, genesis } from '../digest';
import { isText, type JsonObject, type JsonValue, measureJson } from '../json';
import { CLOSE } from '../kind/authorize';
import { own } from '../kind/machine';
import type { Kind } from '../kind/types';
import { compileSchema, type Mismatch } from '../schema';
import { requireTimes } from '../time';
import { decide, type Decision } from './decide';
import { DataFailure, FAILED } from './failure';
import { type ResolvedInput, resolveInputs, scopeOfInputs } from './inputs';
import { type Salts, type SupervisionRecord, writeRecord } from './record';
import type { Observation, Seen, Supervision, SupervisionEvent } from './types';
import { wakeAt } from './wake';

const MAX_INPUT_BYTES = 16 * 1024;

const MAX_ID_LENGTH = 256;

/** A new supervision, from the memory `validateConfig` answered. */
export const openSupervision = (args: {
  supervision_id: string;
  kind: Kind;
  kind_digest: string;
  config: JsonObject;
  config_salt: Uint8Array;
  memory: JsonObject;
  created_at: string;
}): Supervision => {
  const { supervision_id, kind, kind_digest, config, created_at } = args;
  requireTimes([created_at]);
  const config_digest = commit({ value: config, salt: args.config_salt });
  return {
    supervision_id,
    created_at,
    kind_digest,
    config,
    config_digest,
    generation: 0,
    head: genesis({
      supervision_id,
      kind_digest,
      control: kind.evaluator,
      config_digest,
      created_at,
    }),
    memory: {
      ...args.memory,
      state: kind.machine.initial,
      entered_at: created_at,
      open_action: 0,
    },
    last_action: null,
    last_settle: null,
  };
};

const isEventId = (id: string): boolean => {
  return id !== '' && id.length <= MAX_ID_LENGTH && isText(id);
};

const inputProblems = (schema: JsonObject, input: JsonValue): Mismatch[] => {
  // The digest of the request holds the input one level down.
  const size = measureJson([input]);
  if ('error' in size) return [{ at: '', message: size.error }];
  if (size.bytes - '[]'.length > MAX_INPUT_BYTES) {
    const message = `an input has at most ${MAX_INPUT_BYTES} bytes`;
    return [{ at: '', message }];
  }
  return compileSchema(schema)(input).mismatches;
};

/** Why an event is no request to this kind, so it leaves no record. */
export const eventProblems = (args: {
  kind: Kind;
  id: string | null;
  type: string;
  input: JsonValue;
}): Mismatch[] => {
  const { kind, id, type, input } = args;
  const event = own(kind.events, type);
  if (id !== null && !isEventId(id)) {
    const message = `the id of an event is text of 1 to ${MAX_ID_LENGTH} characters`;
    return [{ at: '', message }];
  }
  if (!event && type !== CLOSE) {
    return [{ at: '', message: `the kind declares no event "${type}"` }];
  }
  if (event?.input) return inputProblems(event.input, input);
  if (input === null) return [];
  return [{ at: '', message: `"${type}" takes no input` }];
};

type StepArgs = {
  kind: Kind;
  supervision: Supervision;
  event: SupervisionEvent;
  /**
   * What the host found for each of `inputQueries`, by the name of the input.
   */
  candidates: Record<string, Observation[]>;
  seen: Seen;
  /** The active stop of the project. */
  stop: { id: string } | null;
  now: string;
  salts: Salts;
};

export type StepResult = {
  record: SupervisionRecord;
  action: JsonObject | null;
  /** The supervision for the next step, with the memory after this one. */
  supervision: Supervision;
};

/** What the host checks before it asks. Skipping it is a defect of the host. */
const requireRequest = (args: StepArgs): void => {
  const { kind, supervision, event, candidates, seen, now } = args;
  const [problem] = eventProblems({ kind, ...event });
  if (problem) throw new RangeError(`${problem.at} ${problem.message}`.trim());
  if (event.type === CLOSE && supervision.memory.open_action !== 0) {
    throw new RangeError('a supervision with an open action cannot be closed');
  }
  for (const [name, observations] of Object.entries(candidates)) {
    const streams = new Set(
      observations.map(({ stream_id }) => {
        return stream_id;
      })
    );
    if (streams.size < observations.length) {
      throw new RangeError(`the input "${name}" has two readings of a stream`);
    }
    for (const { stream_id, stream_seq } of observations) {
      // `seen` may lack a stream: a host watches only so many.
      if (stream_seq > (own(seen, stream_id) ?? stream_seq)) {
        throw new RangeError(
          `the input "${name}" has a reading past what was seen of its stream`
        );
      }
    }
  }
  requireTimes([
    now,
    ...Object.values(candidates).flatMap((observations) => {
      return observations.flatMap((observation) => {
        const { observed_at, recorded_at, valid_until } = observation;
        return [observed_at, recorded_at, valid_until];
      });
    }),
  ]);
};

const closing = (supervision: Supervision): Decision => {
  return {
    status: 'CLOSED',
    reason: 'closed',
    rule_id: null,
    effect: 'keeps',
    action: null,
    memory: supervision.memory,
  };
};

const failing = (supervision: Supervision, failure: DataFailure): Decision => {
  return {
    status: FAILED,
    reason: failure.reason,
    rule_id: failure.rule_id,
    effect: 'keeps',
    action: null,
    memory: supervision.memory,
  };
};

const evaluateEvent = (
  args: StepArgs & { inputs: ResolvedInput[] }
): { decision: Decision; wake_at: string | null } => {
  const { kind, supervision, event, stop, now, inputs } = args;
  if (event.type === CLOSE)
    return { decision: closing(supervision), wake_at: null };
  const { type, input, principal } = event;
  const scope: JsonObject = {
    event: { type, input, principal },
    config: supervision.config,
    memory: supervision.memory,
    inputs: scopeOfInputs(inputs),
    now,
    generation: supervision.generation + 1,
  };
  const isStopped = stop !== null;
  const decisionOf = (): Decision => {
    try {
      return decide({ kind, supervision, type, scope, now, isStopped });
    } catch (error) {
      if (!(error instanceof DataFailure)) throw error;
      return failing(supervision, error);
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
  requireRequest(args);
  const { supervision, now, seen } = args;
  const inputs = resolveInputs(args);
  const { decision, wake_at } = evaluateEvent({ ...args, inputs });
  const { status, reason, rule_id, effect, action, memory } = decision;
  const record = writeRecord({
    ...args,
    inputs,
    decision: { status, reason, rule_id, wake_at },
    action,
    memory,
  });
  const { generation } = record;
  const anchor = { generation, evaluated_at: now, seen };
  return {
    record,
    action,
    supervision: {
      ...supervision,
      generation,
      head: record.digest,
      memory,
      last_action: effect === 'acts' ? anchor : supervision.last_action,
      last_settle: effect === 'settles' ? anchor : supervision.last_settle,
    },
  };
};

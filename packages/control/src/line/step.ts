import { commit, genesis } from '../digest';
import { type JsonObject, type JsonValue, measureJson } from '../json';
import { CLOSE } from '../kind/authorize';
import { own } from '../kind/machine';
import type { Kind } from '../kind/types';
import { compileSchema, type Mismatch } from '../schema';
import { requireTimes } from '../time';
import { decide, type Decision } from './decide';
import { DataFailure } from './failure';
import { type ResolvedInput, resolveInputs, scopeOfInputs } from './inputs';
import { type LineRecord, type Salts, writeRecord } from './record';
import type { Line, LineEvent, Observation, Seen } from './types';
import { wakeAt } from './wake';

const MAX_INPUT_BYTES = 16 * 1024;

const MAX_ID_LENGTH = 256;

/** A new line, from the memory `validateConfig` answered. */
export const openLine = (args: {
  line_id: string;
  kind: Kind;
  kind_digest: string;
  config: JsonObject;
  config_salt: Uint8Array;
  memory: JsonObject;
  created_at: string;
}): Line => {
  const { line_id, kind, kind_digest, config, created_at } = args;
  requireTimes([created_at]);
  const config_digest = commit({ value: config, salt: args.config_salt });
  return {
    line_id,
    created_at,
    kind_digest,
    config,
    config_digest,
    generation: 0,
    head: genesis({
      line_id,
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
  return id !== '' && id.length <= MAX_ID_LENGTH && id.isWellFormed();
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
    const message = `the id of an event is well-formed text of 1 to ${MAX_ID_LENGTH} characters`;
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
  line: Line;
  event: LineEvent;
  /** What the host found for each of `inputQueries`, by the name of the input. */
  candidates: Record<string, Observation[]>;
  seen: Seen;
  /** The active stop of the project. */
  stop: { id: string } | null;
  now: string;
  salts: Salts;
};

export type StepResult = {
  record: LineRecord;
  action: JsonObject | null;
  /** The line for the next step, with the memory after this one. */
  line: Line;
};

/** What the host checks before it asks. Skipping it is a defect of the host. */
const requireRequest = (args: StepArgs): void => {
  const { kind, line, event, candidates, now } = args;
  const [problem] = eventProblems({ kind, ...event });
  if (problem) throw new RangeError(`${problem.at} ${problem.message}`.trim());
  if (event.type === CLOSE && line.memory.open_action !== 0) {
    throw new RangeError('a line with an open action cannot be closed');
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

const closing = (line: Line): Decision => {
  return {
    status: 'CLOSED',
    reason: 'closed',
    rule_id: null,
    effect: 'keeps',
    action: null,
    memory: line.memory,
  };
};

const failing = (line: Line, failure: DataFailure): Decision => {
  return {
    status: 'CONTROL_INVALID',
    reason: failure.reason,
    rule_id: failure.rule_id,
    effect: 'keeps',
    action: null,
    memory: line.memory,
  };
};

const evaluateEvent = (
  args: StepArgs & { inputs: ResolvedInput[] }
): { decision: Decision; wake_at: string | null } => {
  const { kind, line, event, stop, now, inputs } = args;
  if (event.type === CLOSE) return { decision: closing(line), wake_at: null };
  const { type, input, principal } = event;
  const scope: JsonObject = {
    event: { type, input, principal },
    config: line.config,
    memory: line.memory,
    inputs: scopeOfInputs(inputs),
    now,
    generation: line.generation + 1,
  };
  try {
    const isStopped = stop !== null;
    const decision = decide({ kind, line, type, scope, now, isStopped });
    const wake_at = wakeAt({
      kind,
      config: line.config,
      before: line.memory,
      memory: decision.memory,
      inputs,
      scope,
      now,
    });
    return { decision, wake_at };
  } catch (error) {
    if (!(error instanceof DataFailure)) throw error;
    // The host keeps the deadline the line had.
    return { decision: failing(line, error), wake_at: null };
  }
};

/**
 * One event, one decision, one record. It reads no clock and writes nothing: a
 * preview is the same call whose answer is thrown away. What the data makes
 * impossible is a `CONTROL_INVALID` record; it throws only for a request the
 * host should have refused.
 */
export const step = (args: StepArgs): StepResult => {
  requireRequest(args);
  const { line, now, seen } = args;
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
    line: {
      ...line,
      generation,
      head: record.digest,
      memory,
      last_action: effect === 'acts' ? anchor : line.last_action,
      last_settle: effect === 'settles' ? anchor : line.last_settle,
    },
  };
};

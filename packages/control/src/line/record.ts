import { commit, digest, requestDigest } from '../digest';
import type { JsonObject, JsonValue } from '../json';
import type { Kind, PrincipalKind } from '../kind/types';
import { commitPrincipal } from './commits';
import type { ResolvedInput } from './inputs';
import type { Line, LineEvent, Seen } from './types';

/** 16 random bytes each: one per content that may be erased by itself. */
export type Salts = {
  event_id: Uint8Array;
  request: Uint8Array;
  input: Uint8Array;
  principal: Uint8Array;
  action: Uint8Array;
  memory: Uint8Array;
};

/** Why a line decided what it decided, with no content in the clear. */
export type LineRecord = {
  line_id: string;
  generation: number;
  event: {
    id_commit?: string;
    type: string;
    input_commit: string;
    cause: JsonValue;
  };
  request_digest: string;
  principal: { kind: PrincipalKind; commit: string };
  evaluated_at: string;
  versions: {
    control: string;
    kind: { key: string; version: number; digest: string };
    config_digest: string;
  };
  seen: Seen;
  inputs: {
    name: string;
    status: string;
    chosen: string[];
    deadline: string | null;
    candidates: {
      observation_id: string;
      stream_seq: number;
      value_commit: string;
      observer: { kind: PrincipalKind; commit: string };
      withdrawn_by: string | null;
    }[];
  }[];
  decision: {
    status: string;
    reason: string;
    state_from: string;
    state_to: string;
    rule_id: string | null;
    action_commit: string | null;
    wake_at: string | null;
  };
  stop: { id: string } | null;
  memory_commit: string;
  prev: string;
  digest: string;
};

/** What the next record of the line follows. */
export const recordDigest = (
  record: LineRecord | Omit<LineRecord, 'digest'>
): string => {
  const { digest: _digest, ...body } = { digest: null, ...record };
  return digest(body);
};

export const versionsOf = (kind: Kind, line: Line): LineRecord['versions'] => {
  const { evaluator: control, key, version } = kind;
  const { kind_digest, config_digest } = line;
  return {
    control,
    kind: { key, version, digest: kind_digest },
    config_digest,
  };
};

const inputRecord = (input: ResolvedInput): LineRecord['inputs'][number] => {
  const { name, status, chosen, deadline, candidates } = input;
  return {
    name,
    status,
    chosen,
    deadline,
    candidates: candidates.map((observation) => {
      const { observation_id, stream_seq, value_commit, withdrawn_by } =
        observation;
      const { kind } = observation.observer;
      return {
        observation_id,
        stream_seq,
        value_commit,
        observer: { kind, commit: observation.observer_commit },
        withdrawn_by,
      };
    }),
  };
};

export const writeRecord = (args: {
  kind: Kind;
  line: Line;
  event: LineEvent;
  seen: Seen;
  stop: { id: string } | null;
  now: string;
  salts: Salts;
  inputs: ResolvedInput[];
  decision: Omit<
    LineRecord['decision'],
    'action_commit' | 'state_from' | 'state_to'
  >;
  action: JsonObject | null;
  memory: Line['memory'];
}): LineRecord => {
  const { kind, line, event, stop, salts, decision, action, memory } = args;
  const { type, input } = event;
  const body = {
    line_id: line.line_id,
    generation: line.generation + 1,
    event: {
      ...(event.id === null
        ? {}
        : { id_commit: commit({ value: event.id, salt: salts.event_id }) }),
      type,
      input_commit: commit({ value: input, salt: salts.input }),
      cause: event.cause,
    },
    request_digest: requestDigest({
      principal: event.principal,
      type,
      input,
      salt: salts.request,
    }),
    principal: {
      kind: event.principal.kind,
      commit: commitPrincipal({
        principal: event.principal,
        salt: salts.principal,
      }),
    },
    evaluated_at: args.now,
    versions: versionsOf(kind, line),
    seen: args.seen,
    inputs: args.inputs.map(inputRecord),
    decision: {
      ...decision,
      state_from: line.memory.state,
      state_to: memory.state,
      action_commit: action && commit({ value: action, salt: salts.action }),
    },
    stop: stop && { id: stop.id },
    memory_commit: commit({ value: memory, salt: salts.memory }),
    prev: line.head,
  };
  return { ...body, digest: recordDigest(body) };
};

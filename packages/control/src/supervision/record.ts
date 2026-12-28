import { commit, digest } from '../digest';
import type { JsonObject, JsonValue } from '../json';
import { CLOSE } from '../kind/authorize';
import type { Effect, Kind, Meaning } from '../kind/types';
import { commitPrincipal } from './commitments';
import type { ResolvedInput } from './inputs';
import type {
  AuditedSupervision,
  Committed,
  Evidence,
  Memory,
  Seen,
  Supervision,
  SupervisionEvent,
} from './types';

/** The contents that may be erased, each by itself. */
export const SALTED = [
  'event_id',
  'input',
  'principal',
  'action',
  'memory',
] as const;

/** 16 random bytes each for one content. */
export type Salts = Record<(typeof SALTED)[number], Uint8Array>;

/** Why a supervision decided what it decided, with no content in the clear. */
export type SupervisionRecord = {
  supervision_id: string;
  generation: number;
  event: {
    /** `null` for an event with none, as the clock's. */
    id_commitment: string | null;
    type: string;
    input_commitment: string;
    cause: JsonValue;
  };
  principal: Committed;
  evaluated_at: string;
  versions: {
    evaluator: string;
    kind: { key: string; version: number; digest: string };
    config_commitment: string;
  };
  seen: Seen;
  inputs: {
    name: string;
    status: string;
    chosen: string[];
    deadline: string | null;
    /** Each with what became of it before the decision. */
    candidates: (Evidence & {
      redacted: boolean;
      withdrawn_by: Evidence | null;
    })[];
  }[];
  decision: {
    status: string;
    /** What the status says to who follows, and what became of the action. */
    meaning: Meaning;
    effect: Effect;
    reason: string;
    state_from: string;
    state_to: string;
    rule_id: string | null;
    action_commitment: string | null;
    /** Until when the action decided here may be done. */
    action_until: string | null;
    wake_at: string | null;
  };
  stop: { id: string } | null;
  memory_commitment: string;
  prev: string;
  digest: string;
};

/** What the next record of the supervision follows. */
export const recordDigest = (
  record: SupervisionRecord | Omit<SupervisionRecord, 'digest'>
): string => {
  const { digest: _digest, ...body } = { digest: null, ...record };
  return digest(body);
};

export const versionsOf = (
  kind: Kind,
  supervision: AuditedSupervision
): SupervisionRecord['versions'] => {
  const { evaluator, key, version } = kind;
  const { kind_digest, config_commitment } = supervision;
  return {
    evaluator,
    kind: { key, version, digest: kind_digest },
    config_commitment,
  };
};

/** The supervision as a record leaves it, with the memory after it. */
export const afterRecord = <T extends AuditedSupervision>(args: {
  supervision: T;
  record: SupervisionRecord;
  memory: Memory;
}): T => {
  const { supervision, record, memory } = args;
  const { generation, evaluated_at, seen, decision, event } = record;
  const { effect } = decision;
  const anchor = { generation, evaluated_at, seen };
  return {
    ...supervision,
    generation,
    head: record.digest,
    memory,
    evaluated_at,
    closed: event.type === CLOSE,
    last_action: effect === 'acts' ? anchor : supervision.last_action,
    last_settle: effect === 'settles' ? anchor : supervision.last_settle,
  };
};

const inputRecord = (
  input: ResolvedInput
): SupervisionRecord['inputs'][number] => {
  const { name, status, chosen, deadline, candidates } = input;
  return {
    name,
    status,
    chosen,
    deadline,
    candidates: candidates.map((observation) => {
      const { observation_id, stream_seq } = observation;
      const { redacted, withdrawn_by } = observation;
      const { kind } = observation.observer;
      return {
        observation_id,
        stream_seq,
        commitment: observation.value_commitment,
        observer: { kind, commitment: observation.observer_commitment },
        redacted,
        withdrawn_by,
      };
    }),
  };
};

export const writeRecord = (args: {
  kind: Kind;
  supervision: Supervision;
  event: SupervisionEvent;
  seen: Seen;
  stop: { id: string } | null;
  now: string;
  salts: Salts;
  inputs: ResolvedInput[];
  decision: Omit<
    SupervisionRecord['decision'],
    'action_commitment' | 'state_from' | 'state_to'
  >;
  action: JsonObject | null;
  memory: Memory;
}): SupervisionRecord => {
  const { kind, supervision, event, stop, salts, decision, action, memory } =
    args;
  const { type, input } = event;
  const body = {
    supervision_id: supervision.supervision_id,
    generation: supervision.generation + 1,
    event: {
      id_commitment:
        event.id && commit({ value: event.id, salt: salts.event_id }),
      type,
      input_commitment: commit({ value: input, salt: salts.input }),
      cause: event.cause,
    },
    principal: {
      kind: event.principal.kind,
      commitment: commitPrincipal({
        principal: event.principal,
        salt: salts.principal,
      }),
    },
    evaluated_at: args.now,
    versions: versionsOf(kind, supervision),
    seen: args.seen,
    inputs: args.inputs.map(inputRecord),
    decision: {
      ...decision,
      state_from: supervision.memory.state,
      state_to: memory.state,
      action_commitment:
        action && commit({ value: action, salt: salts.action }),
    },
    stop: stop && { id: stop.id },
    memory_commitment: commit({ value: memory, salt: salts.memory }),
    prev: supervision.head,
  };
  return { ...body, digest: recordDigest(body) };
};

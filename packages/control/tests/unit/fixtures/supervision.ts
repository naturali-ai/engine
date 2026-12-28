import { isDeepStrictEqual } from 'node:util';

import {
  commitPrincipal,
  inputQueries,
  type InputQuery,
  type JsonObject,
  type JsonValue,
  type Kind,
  type Observation,
  openSupervision,
  type Sender,
  step,
  type StepResult,
  type Supervision,
} from 'src/index';
import { decisionsAt } from 'src/supervision/decide';
import type { Evidence, SupervisionEvent } from 'src/supervision/types';
import { soonAfter } from 'src/supervision/wake';

import { accepted, kindJson, RESTOCK_CONFIG } from './kinds';

export const OPENED = '2026-01-01T10:00:00.000Z';

/** The time some seconds after the supervision was opened. */
export const at = (seconds: number): string => {
  return new Date(Date.parse(OPENED) + seconds * 1000).toISOString();
};

const salt = (byte: number): Uint8Array => {
  return new Uint8Array(16).fill(byte);
};

export const SALTS = {
  event_id: salt(1),
  input: salt(3),
  principal: salt(4),
  action: salt(5),
  memory: salt(6),
};

/** Who each config makes the provisioner. */
export const CREATOR: Sender = {
  type: 'user',
  id: 'p',
  kind: 'human',
  identity: 'user:p',
  acts_for: null,
};

export const CREATOR_SALT = salt(8);

export const COMMITTED_CREATOR = {
  kind: CREATOR.kind,
  commitment: commitPrincipal({ principal: CREATOR, salt: CREATOR_SALT }),
};

export const start = (args: {
  kind: Kind;
  config: JsonObject;
}): Supervision => {
  const { supervision } = openSupervision({
    ...args,
    supervision_id: 'sup_1',
    config_salt: salt(9),
    creator: COMMITTED_CREATOR,
    created_at: OPENED,
  });
  return supervision;
};

export const tick: SupervisionEvent = {
  id: null,
  type: 'tick',
  input: null,
  cause: null,
  principal: {
    type: 'host',
    id: 'engine',
    kind: 'service',
    identity: 'host:engine',
    acts_for: null,
  },
};

export const sent = (
  type: string,
  input: JsonValue,
  user: string
): SupervisionEvent => {
  return {
    id: `${type}-${user}`,
    type,
    input,
    cause: null,
    principal: {
      type: 'user',
      id: user,
      kind: 'human',
      identity: `user:${user}`,
      acts_for: null,
    },
  };
};

/** The last reading of a stream of the meter `m`, recorded when observed. */
export const reading = (
  edit: Partial<Observation> & { recorded_at: string }
): Observation => {
  return {
    observation_id: `obs_${edit.stream_seq ?? 1}`,
    stream_id: 'stream_m',
    stream_seq: 1,
    subject: 'store:1',
    name: 'stock.level',
    revision: null,
    value: { qty: 9 },
    observed_at: edit.recorded_at,
    valid_until: null,
    causation: null,
    withdrawn_by: null,
    redacted: false,
    observer: { type: 'service', id: 'm', kind: 'service', identity: 'svc:m' },
    value_commitment: 'sha256s:value',
    observer_commitment: 'sha256s:observer',
    ...edit,
  };
};

/** What withdrew a reading, at this place of its stream. */
export const withdrawal = (
  stream_seq: number,
  observation_id = 'obs_w'
): Evidence => {
  return {
    observation_id,
    stream_seq,
    commitment: 'sha256s:withdrawal',
    observer: { kind: 'service', commitment: 'sha256s:observer' },
  };
};

/** The last place of its stream that a reading tells of. */
export const lastPlaceOf = ({
  stream_seq,
  withdrawn_by,
}: Observation): number => {
  return withdrawn_by?.stream_seq ?? stream_seq;
};

/**
 * What the host finds: the last reading of each stream that has the revision.
 */
const lastOf = (
  readings: Observation[],
  { name, revision }: InputQuery
): Observation[] => {
  const matching = readings.filter((reading) => {
    return (
      reading.name === name &&
      (revision === null || reading.revision === revision)
    );
  });
  return matching.filter(({ stream_id, stream_seq }) => {
    return matching.every((other) => {
      return other.stream_id !== stream_id || other.stream_seq <= stream_seq;
    });
  });
};

/** An audit accuses whatever `decisionsAt` lacks, so it has all that is decided. */
const requireTold = (kind: Kind, { record }: StepResult): void => {
  const { decision, event, stop, evaluated_at } = record;
  const { status, reason, rule_id, effect, state_from, state_to } = decision;
  const said = { status, reason, rule_id, effect, state_to };
  const isTold = decisionsAt({
    kind,
    state: state_from,
    event: event.type,
    isStopped: stop !== null,
  }).some((may) => {
    return isDeepStrictEqual(may, said);
  });
  const { wake_at } = decision;
  const isSoon = wake_at !== null && wake_at < soonAfter(evaluated_at);
  if (isTold && !isSoon) return;
  throw new Error(`no kind tells of ${JSON.stringify(decision)}`);
};

export const run = (args: {
  kind: Kind;
  supervision: Supervision;
  now: string;
  event?: SupervisionEvent;
  readings?: Observation[];
  seen?: Record<string, number>;
  stop?: { id: string };
}): StepResult => {
  const {
    kind,
    supervision,
    event = tick,
    readings = [],
    stop = null,
    now,
  } = args;
  const queries = inputQueries({ kind, supervision, event });
  const candidates = Object.fromEntries(
    Object.entries(queries).map(([name, query]) => {
      return [name, lastOf(readings, query)];
    })
  );
  const seen =
    args.seen ??
    Object.fromEntries(
      [...readings]
        .sort((left, right) => {
          return lastPlaceOf(left) - lastPlaceOf(right);
        })
        .map((observation) => {
          return [observation.stream_id, lastPlaceOf(observation)];
        })
    );
  const result = step({
    kind,
    supervision,
    event,
    candidates,
    seen,
    stop,
    now,
    salts: SALTS,
  });
  requireTold(kind, result);
  return result;
};

export const restock = accepted(kindJson('restock'));

export const fourEyes = accepted(kindJson('four-eyes'));

export const opened = (): Supervision => {
  return start({ kind: restock, config: RESTOCK_CONFIG });
};

export const level = (seconds: number, qty: number, seq = 1) => {
  return reading({
    recorded_at: at(seconds),
    stream_seq: seq,
    value: { qty },
  });
};

export const decided = ({ record }: StepResult) => {
  const { status, reason, state_to, rule_id } = record.decision;
  return { status, reason, state_to, rule_id };
};

export const inState = (
  supervision: Supervision,
  state: string,
  edit: JsonObject = {}
): Supervision => {
  return { ...supervision, memory: { ...supervision.memory, ...edit, state } };
};

/**
 * Below the minimum at 10 s: the supervision orders, and waits for the
 * delivery.
 */
export const ordered = (kind = restock): Supervision => {
  const result = run({
    kind,
    supervision: start({ kind, config: RESTOCK_CONFIG }),
    now: at(10),
    readings: [level(9, 2)],
  });
  expect(result.action).toEqual({ order_up_to: 20 });
  return result.supervision;
};

export const overdue = (): Supervision => {
  return run({ kind: restock, supervision: ordered(), now: at(3610) })
    .supervision;
};

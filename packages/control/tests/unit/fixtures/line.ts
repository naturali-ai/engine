import {
  digest,
  inputQueries,
  type InputQuery,
  type JsonObject,
  type JsonValue,
  type Kind,
  type Line,
  type LineEvent,
  type Observation,
  openLine,
  step,
  type StepResult,
  validateConfig,
} from 'src/index';

import { accepted, kindJson, RESTOCK_CONFIG } from './kinds';

export const OPENED = '2026-01-01T10:00:00.000Z';

/** The time some seconds after the line was opened. */
export const at = (seconds: number): string => {
  return new Date(Date.parse(OPENED) + seconds * 1000).toISOString();
};

const salt = (byte: number): Uint8Array => {
  return new Uint8Array(16).fill(byte);
};

export const SALTS = {
  event_id: salt(1),
  request: salt(2),
  input: salt(3),
  principal: salt(4),
  action: salt(5),
  memory: salt(6),
};

export const start = (args: { kind: Kind; config: JsonObject }): Line => {
  const { memory, problems } = validateConfig(args);
  expect(problems).toEqual([]);
  if (!memory) throw new Error('the config was refused');
  return openLine({
    ...args,
    memory,
    line_id: 'line_1',
    kind_digest: digest(args.kind),
    config_salt: salt(9),
    created_at: OPENED,
  });
};

export const tick: LineEvent = {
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
): LineEvent => {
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
    value_commit: 'sha256s:value',
    observer_commit: 'sha256s:observer',
    ...edit,
  };
};

/** What the host finds: the last reading of each stream that has the revision. */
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

export const run = (args: {
  kind: Kind;
  line: Line;
  now: string;
  event?: LineEvent;
  readings?: Observation[];
  seen?: Record<string, number>;
  stop?: { id: string };
}): StepResult => {
  const { kind, line, event = tick, readings = [], stop = null, now } = args;
  const queries = inputQueries({ kind, line, event });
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
          return left.stream_seq - right.stream_seq;
        })
        .map(({ stream_id, stream_seq }) => {
          return [stream_id, stream_seq];
        })
    );
  return step({
    kind,
    line,
    event,
    candidates,
    seen,
    stop,
    now,
    salts: SALTS,
  });
};

export const restock = accepted(kindJson('restock'));

export const fourEyes = accepted(kindJson('four-eyes'));

export const opened = (): Line => {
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
  line: Line,
  state: string,
  edit: JsonObject = {}
): Line => {
  return { ...line, memory: { ...line.memory, ...edit, state } };
};

/** Below the minimum at 10 s: the line orders, and waits for the delivery. */
export const ordered = (): Line => {
  const result = run({
    kind: restock,
    line: opened(),
    now: at(10),
    readings: [level(9, 2)],
  });
  expect(result.action).toEqual({ order_qty: 18 });
  return result.line;
};

export const overdue = (): Line => {
  return run({ kind: restock, line: ordered(), now: at(3610) }).line;
};

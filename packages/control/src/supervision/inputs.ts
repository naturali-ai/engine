import { evaluate } from '../expr/evaluate';
import type { JsonObject, JsonValue } from '../json';
import { CLOSE } from '../kind/authorize';
import { secondsOf } from '../kind/deadline';
import type { ReadingField } from '../kind/expressions';
import { own } from '../kind/machine';
import { hasRole, type Holder, holdersOf } from '../kind/roles';
import type { Kind, KindInput, PrincipalKind } from '../kind/types';
import { compileSchema } from '../schema';
import { addSeconds } from '../time';
import { attempt, DataFailure, orNone } from './failure';
import type { Observation, Seen, Supervision, SupervisionEvent } from './types';

/** What the host asks for one input: the last reading of each stream. */
export type InputQuery = {
  subject: string;
  name: string;
  /** Applied before the last reading of a stream is taken. `null` for any. */
  revision: string | null;
  /** Who may have observed it, as the config binds the role. */
  observers: Holder[];
  /** And as what: one id may stand for a person and for their agent. */
  principal_kind: PrincipalKind[];
  /** After `seen` in a stream, and from these times on. */
  since: { recorded_at: string; observed_at: string | null; seen: Seen };
  causation: string | null;
};

type InputStatus =
  'expired' | 'invalid' | 'missing' | 'ok' | 'unreadable' | 'withdrawn';

type Reading = {
  observation: Observation;
  status: InputStatus;
  deadline: string | null;
};

export type ResolvedInput = {
  name: string;
  status: InputStatus;
  /** The first time at which an `ok` or `invalid` reading it holds expires. */
  deadline: string | null;
  chosen: string[];
  /** When the first reading of the future comes to pass. */
  arrives: string | null;
  candidates: Observation[];
  /** What the rule reads. It throws where the input is `unreadable`. */
  read: () => JsonObject;
};

type Asking = { kind: Kind; supervision: Supervision; event: SupervisionEvent };

const MAX_STREAMS = 64;

const textOf = (expression: JsonValue, scope: JsonObject): string => {
  return attempt({
    rule_id: null,
    run: () => {
      const value = evaluate({ expression, scope });
      if (typeof value === 'string' && value !== '') return value;
      throw new DataFailure({ reason: 'evaluation_failed' });
    },
  });
};

/** The readings that wake a supervision of this config, and who asks for each. */
export const watchedReadings = (args: {
  kind: Kind;
  config: JsonObject;
}): { at: string; subject: string; name: string; observers: Holder[] }[] => {
  const { kind, config } = args;
  return kind.inputs.flatMap(({ observation, observer }, index) => {
    const { name, subject: expression } = observation;
    const observers = holdersOf(config, observer);
    const subject = orNone(() => {
      return textOf(expression, { config });
    });
    const at = `/inputs/${index}/observation/subject`;
    return subject === null ? [] : [{ at, subject, name, observers }];
  });
};

const sinceOf = (
  since: KindInput['since'],
  supervision: Supervision
): InputQuery['since'] | null => {
  const { created_at, last_action, last_settle } = supervision;
  const opened = { evaluated_at: created_at, seen: {} };
  const marks: Record<KindInput['since'], typeof opened | null> = {
    last_action,
    last_settle: last_settle ?? opened,
    supervision_opened: opened,
  };
  const mark = marks[since];
  if (!mark) return null;
  const { evaluated_at: recorded_at, seen } = mark;
  const observed_at = mark === last_settle ? recorded_at : null;
  return { recorded_at, observed_at, seen };
};

/** What an expression reads, but for the time and what was observed. */
export const scopeOf = ({ supervision, event }: Asking): JsonObject => {
  const { config, memory, generation } = supervision;
  const { type, input, principal } = event;
  const sent = { type, input, principal };
  return { config, memory, generation: generation + 1, event: sent };
};

/** `null` when the input counts from an action, and there was none. */
const queryOf = (args: Asking & { input: KindInput }): InputQuery | null => {
  const { kind, supervision, input } = args;
  const since = sinceOf(input.since, supervision);
  if (!since || (input.causation && !supervision.last_action)) return null;
  const scope = scopeOf(args);
  const { subject, name, revision } = input.observation;
  return {
    subject: textOf(subject, scope),
    name,
    revision: revision === undefined ? null : textOf(revision, scope),
    observers: holdersOf(supervision.config, input.observer),
    principal_kind: kind.roles[input.observer].principal_kind ?? [],
    since,
    causation: input.causation
      ? `supervision:${supervision.supervision_id}:${supervision.last_action?.generation}`
      : null,
  };
};

/**
 * What the host asks before a step, all in one `SELECT`: of each input that can
 * be asked, the last reading of each of its streams, up to 65 streams that
 * count from the times of `since`.
 */
export const inputQueries = (args: Asking): Record<string, InputQuery> => {
  if (args.event.type === CLOSE) return {};
  return Object.fromEntries(
    args.kind.inputs.flatMap((input) => {
      // The step finds the same failure, and records it.
      const query = orNone(() => {
        return queryOf({ ...args, input });
      });
      return query ? [[input.name, query]] : [];
    })
  );
};

/** Whether it was observed and recorded where the query counts from. */
const isSince = (args: {
  since: InputQuery['since'];
  observation: Observation;
}): boolean => {
  const { since, observation } = args;
  const { recorded_at, observed_at, stream_id, stream_seq } = observation;
  return (
    recorded_at >= since.recorded_at &&
    (since.observed_at === null || observed_at >= since.observed_at) &&
    stream_seq > (own(since.seen, stream_id) ?? 0)
  );
};

const answers = (args: {
  query: InputQuery;
  observation: Observation;
}): boolean => {
  const { query, observation } = args;
  const { revision, causation, since } = query;
  return (
    observation.subject === query.subject &&
    observation.name === query.name &&
    [null, observation.revision].includes(revision) &&
    [null, observation.causation].includes(causation) &&
    isSince({ since, observation })
  );
};

export const earliest = (
  times: (string | null | undefined)[]
): string | null => {
  const [first] = times
    .filter((time) => {
      return typeof time === 'string';
    })
    .sort();
  return first ?? null;
};

/**
 * A meter may run a little ahead, and a reading may be recorded between `now`
 * and the query. Its stream was seen, so nothing else would wake the
 * supervision.
 */
const arrivalOf = ({ observed_at, recorded_at }: Observation): string => {
  return observed_at > recorded_at ? observed_at : recorded_at;
};

const deadlineOf = (
  input: KindInput,
  observation: Observation,
  config: JsonObject
): string | null => {
  const { max_age } = input;
  const { observed_at: time, valid_until } = observation;
  const aged =
    max_age === undefined
      ? undefined
      : addSeconds({ time, seconds: secondsOf(max_age, config) });
  return earliest([valid_until, aged]);
};

const readingOf = (args: {
  input: KindInput;
  observation: Observation;
  config: JsonObject;
  now: string;
}): Reading => {
  const { input, observation, config, now } = args;
  const deadline = deadlineOf(input, observation, config);
  const statusOf = (): InputStatus => {
    if (observation.withdrawn_by !== null) return 'withdrawn';
    // What no longer counts has no value, so nothing asks what it was.
    if (deadline !== null && now >= deadline) return 'expired';
    const { mismatches } = compileSchema(input.value)(observation.value);
    return mismatches.length > 0 ? 'invalid' : 'ok';
  };
  return { observation, status: statusOf(), deadline };
};

/** What a rule reads of one reading. Only what is `ok` has a value. */
const viewOf = ({ observation, status, deadline }: Reading): JsonObject => {
  const { revision, observed_at, recorded_at, observation_id, observer } =
    observation;
  const view: Record<Exclude<ReadingField, 'value'>, JsonValue> = {
    status,
    revision,
    observed_at,
    recorded_at,
    deadline,
    observation_id,
    observer,
  };
  return status === 'ok' ? { ...view, value: observation.value } : view;
};

/**
 * The last observed first. The id settles a tie, so any order answers the same.
 */
const byObserved = (left: Observation, right: Observation): number => {
  // Two times are as long, so the pair compares as the first, then the second.
  const keys = (observation: Observation) => {
    const { observed_at, recorded_at, observation_id } = observation;
    return [`${observed_at} ${recorded_at}`, observation_id];
  };
  const [time, id] = keys(left);
  const [otherTime, otherId] = keys(right);
  if (time !== otherTime) return time < otherTime ? 1 : -1;
  if (id === otherId) return 0;
  return id < otherId ? -1 : 1;
};

const nothing = () => {
  const status: InputStatus = 'missing';
  return { status, chosen: [], deadline: null, view: { status } };
};

const pickAll = (readings: Reading[]) => {
  if (readings.length === 0) return nothing();
  const valid = readings.filter(({ status }) => {
    return status === 'ok';
  });
  const status = (valid[0] ?? readings[0]).status;
  // What is invalid expires as what is ok does.
  const running = readings.filter(({ status }) => {
    return status === 'ok' || status === 'invalid';
  });
  const deadline = earliest(
    running.map((reading) => {
      return reading.deadline;
    })
  );
  const view = { status, deadline, value: readings.map(viewOf) };
  return { status, chosen: readings, deadline, view };
};

const pickLatest = (readings: Reading[]) => {
  const last = readings.find(({ status }) => {
    return status !== 'withdrawn';
  });
  if (!last) return nothing();
  const { status, deadline } = last;
  return { status, chosen: [last], deadline, view: viewOf(last) };
};

const PICKS = { all: pickAll, latest: pickLatest } satisfies Record<
  KindInput['pick'],
  unknown
>;

const unreadable = (args: {
  name: string;
  failure: DataFailure;
  candidates: Observation[];
}): ResolvedInput => {
  return {
    name: args.name,
    status: 'unreadable',
    deadline: null,
    chosen: [],
    arrives: null,
    candidates: args.candidates,
    read: () => {
      throw args.failure;
    },
  };
};

const resolve = (
  args: Asking & {
    input: KindInput;
    candidates: Observation[];
    now: string;
  }
): ResolvedInput => {
  const { kind, supervision, input, now } = args;
  const query = queryOf(args);
  const { name, observer: role } = input;
  const candidates = args.candidates
    .filter((observation) => {
      return (
        query !== null &&
        answers({ query, observation }) &&
        hasRole({
          kind,
          config: supervision.config,
          role,
          principal: observation.observer,
        })
      );
    })
    .sort(byObserved);
  if (candidates.length > MAX_STREAMS) {
    return unreadable({
      name,
      failure: new DataFailure({ reason: 'candidates_exceeded' }),
      // One more than fit: enough for an audit to find the same.
      candidates: candidates.slice(0, MAX_STREAMS + 1),
    });
  }
  const readings = candidates
    .filter((observation) => {
      return arrivalOf(observation) <= now;
    })
    .map((observation) => {
      const { config } = supervision;
      return readingOf({ input, observation, config, now });
    });
  const future = candidates.filter((observation) => {
    return arrivalOf(observation) > now;
  });
  const { status, chosen, deadline, view } = PICKS[input.pick](readings);
  return {
    name,
    status,
    deadline,
    arrives: earliest(future.map(arrivalOf)),
    chosen: chosen.map(({ observation }) => {
      return observation.observation_id;
    }),
    candidates,
    read: () => {
      return view;
    },
  };
};

/**
 * Each input as the rule sees it at `now`. One that cannot be resolved fails
 * only who reads it, so a person can still decide without the measurement.
 */
export const resolveInputs = (
  args: Asking & { candidates: Record<string, Observation[]>; now: string }
): ResolvedInput[] => {
  if (args.event.type === CLOSE) return [];
  return args.kind.inputs.map((input) => {
    const candidates = own(args.candidates, input.name) ?? [];
    try {
      return resolve({ ...args, input, candidates });
    } catch (error) {
      if (!(error instanceof DataFailure)) throw error;
      return unreadable({ name: input.name, failure: error, candidates: [] });
    }
  });
};

/** The inputs by name, each read only when an expression reaches it. */
export const scopeOfInputs = (inputs: ResolvedInput[]): JsonObject => {
  const scope: JsonObject = {};
  for (const { name, read } of inputs) {
    Object.defineProperty(scope, name, { enumerable: true, get: read });
  }
  return scope;
};

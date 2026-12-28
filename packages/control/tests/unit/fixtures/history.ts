import {
  type AuditEntry,
  type AuditHeader,
  commitObservation,
  commitPrincipal,
  type JsonObject,
  type Kind,
  type Observation,
  type Seen,
  type StepResult,
  type Supervision,
} from 'src/index';
import type { ObservationBody } from 'src/supervision/commitments';
import { recordDigest } from 'src/supervision/record';
import type { SupervisionEvent } from 'src/supervision/types';

import { RESTOCK_CONFIG } from './kinds';
import {
  at,
  COMMITTED_CREATOR,
  CREATOR,
  CREATOR_SALT,
  level,
  restock,
  run,
  SALTS,
  sent,
  start,
  tick,
} from './supervision';

const hex = (salt: Uint8Array): string => {
  return Buffer.from(salt).toString('hex');
};

const SALT = new Uint8Array(16).fill(7);

const bodyOf = (observation: Observation): ObservationBody => {
  const {
    observer: _observer,
    value_commitment: _value,
    observer_commitment: _who,
    withdrawn_by: _withdrawn,
    redacted: _redacted,
    ...body
  } = observation;
  return { ...body, withdraws: null };
};

/** The observation that takes a reading back, by who made it. */
const withdrawalsOf = (observation: Observation): ObservationBody[] => {
  const { withdrawn_by, observation_id: withdraws } = observation;
  if (!withdrawn_by) return [];
  const { observation_id, stream_seq } = withdrawn_by;
  return [
    {
      ...bodyOf(observation),
      observation_id,
      stream_seq,
      value: null,
      revision: null,
      valid_until: null,
      causation: null,
      withdraws,
    },
  ];
};

/** A reading as the host stores it, with the commitments of its content. */
export const stored = (observation: Observation): Observation => {
  const { observer } = observation;
  const commitment = commitPrincipal({ principal: observer, salt: SALT });
  const committed = { kind: observer.kind, commitment };
  const [withdrawn_by = null] = withdrawalsOf(observation).map((body) => {
    const { observation_id, stream_seq } = body;
    return {
      observation_id,
      stream_seq,
      commitment: commitObservation({ body, salt: SALT }),
      observer: committed,
    };
  });
  return {
    ...observation,
    value_commitment: commitObservation({
      body: bodyOf(observation),
      salt: SALT,
    }),
    observer_commitment: commitment,
    withdrawn_by,
  };
};

const entryOf = (args: {
  event: SupervisionEvent;
  readings: Observation[];
  result: StepResult;
}): AuditEntry => {
  const { event, readings, result } = args;
  const named = result.record.inputs.flatMap(({ candidates }) => {
    return candidates.map(({ observation_id }) => {
      return observation_id;
    });
  });
  const { event_id, input, principal, action, memory } = SALTS;
  return structuredClone({
    record: result.record,
    content: {
      event_id: event.id,
      input: event.input,
      principal: event.principal,
      action: result.action,
      memory: result.supervision.memory,
    },
    salts: {
      event_id: hex(event_id),
      input: hex(input),
      principal: hex(principal),
      action: hex(action),
      memory: hex(memory),
    },
    observations: readings
      .filter(({ observation_id }) => {
        return named.includes(observation_id);
      })
      .flatMap((observation) => {
        const { observer } = observation;
        const bodies = [bodyOf(observation), ...withdrawalsOf(observation)];
        return bodies.map((body) => {
          const { observation_id, withdraws } = body;
          const salt = hex(SALT);
          const isErased = observation.redacted && withdraws === null;
          return {
            observation_id,
            ...(isErased ? {} : { body, salt }),
            observer: { ...observer },
            observer_salt: salt,
          };
        });
      }),
  });
};

type Move = {
  now: string;
  event?: SupervisionEvent;
  readings?: Observation[];
  seen?: Seen;
  stop?: { id: string };
  /** What a host that forges the record would tell the step. */
  forged?: Partial<Supervision>;
};

/** What a host would export of a supervision that took these events. */
export const historyOf = (args: {
  kind: Kind;
  config: JsonObject;
  moves: Move[];
}): {
  header: AuditHeader;
  entries: AuditEntry[];
  supervision: Supervision;
} => {
  const { kind, config } = args;
  let supervision = start({ kind, config });
  const { supervision_id, created_at } = supervision;
  const entries = args.moves.map(({ event = tick, forged, ...move }) => {
    const readings = (move.readings ?? []).map(stored);
    const result = run({
      ...move,
      kind,
      supervision: { ...supervision, ...forged },
      event,
      readings,
    });
    supervision = result.supervision;
    return entryOf({ event, readings, result });
  });
  return structuredClone({
    header: {
      format: 'supervision/1' as const,
      supervision_id,
      created_at,
      kind,
      config,
      config_salt: hex(new Uint8Array(16).fill(9)),
      config_commitment: supervision.config_commitment,
      creator: COMMITTED_CREATOR,
      content: { creator: CREATOR },
      salts: { creator: hex(CREATOR_SALT) },
      head: supervision.head,
    },
    entries,
    supervision,
  });
};

/** Writes the digests again from there on, as who owns the table could. */
export const rechain = (entries: AuditEntry[], header: AuditHeader) => {
  let prev = entries[0].record.prev;
  for (const { record } of entries) {
    record.prev = prev;
    record.digest = recordDigest(record);
    prev = record.digest;
  }
  header.head = prev;
};

/** The export of a supervision whose config was erased, with its salt. */
export const withoutConfig = ({
  config: _config,
  config_salt: _salt,
  ...header
}: AuditHeader): AuditHeader => {
  return header;
};

/** Orders, sees it arrive, orders again, runs late and a person settles. */
export const restocked = (kind = restock) => {
  return historyOf({
    kind,
    config: RESTOCK_CONFIG,
    moves: [
      { now: at(10), readings: [level(9, 2)] },
      { now: at(20), readings: [level(19, 15, 2)] },
      { now: at(30), readings: [level(29, 1, 3)], stop: { id: 'stop_1' } },
      { now: at(40), readings: [level(39, 1, 4)] },
      { now: at(3640), readings: [level(39, 1, 4)] },
      {
        now: at(3700),
        event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
        readings: [level(39, 1, 4)],
      },
      { now: at(3710), readings: [level(39, 1, 4)] },
      { now: at(3720), readings: [level(3715, 12, 5)] },
      { now: at(3730), event: sent('close', null, 'p') },
    ],
  });
};

/** What a host may erase of every record and still have the chain. */
export const erasures = (args: {
  header: AuditHeader;
  entries: AuditEntry[];
}) => {
  const { header, entries } = args;
  const bare = withoutConfig(header);
  const forgetful = entries.map(({ content, salts, ...entry }) => {
    const { memory: _memory, ...kept } = content;
    const { memory: _salt, ...others } = salts;
    return { ...entry, content: kept, salts: others };
  });
  return [
    { header: bare, entries },
    { header, entries: forgetful },
    { header: bare, entries: forgetful },
  ];
};

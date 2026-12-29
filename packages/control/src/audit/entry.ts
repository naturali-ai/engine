import type { JsonObject, JsonValue } from '../json';
import { compileSchema } from '../schema';
import type { ObservationBody } from '../supervision/commitments';
import {
  SALTED,
  type Salts,
  type SupervisionRecord,
} from '../supervision/record';
import {
  COMMITTED,
  count,
  EVIDENCE,
  list,
  object,
  OBSERVER,
  orNull,
  SAID,
  SEEN,
  SENDER,
  STOP,
  text,
  WITHDRAWAL,
} from '../supervision/shapes';
import type {
  Committed,
  Memory,
  Observation,
  Sender,
} from '../supervision/types';

const FORMAT = 'supervision/1';

/** What a supervision starts from, and the digest of its last record. */
export type AuditHeader = {
  format: typeof FORMAT;
  supervision_id: string;
  created_at: string;
  kind: JsonValue;
  /** Erased, it is absent with its salt, and its commitment remains. */
  config?: JsonValue;
  /** In hexadecimal, as every salt here. */
  config_salt?: string;
  config_commitment: string;
  creator: Committed;
  /** Who the creator is. Erased, both are absent. */
  content: { creator?: Sender };
  salts: { creator?: string };
  head: string;
};

/** What the host kept of an observation. */
export type StoredObservation = {
  observation_id: string;
  body?: ObservationBody;
  salt?: string;
  observer?: Observation['observer'];
  observer_salt?: string;
};

/**
 * A record with what it commits to. An erased content is absent, and so is its
 * salt: a `null` is a content.
 */
export type AuditEntry = {
  record: SupervisionRecord;
  content: {
    event_id?: string | null;
    input?: JsonValue;
    principal?: Sender;
    action?: JsonObject | null;
    memory?: Memory;
  };
  salts: { [Name in keyof Salts]?: string };
  /** Those its inputs name, once each, and those that withdrew them. */
  observations: StoredObservation[];
};

const salt = { type: 'string', minLength: 32, maxLength: 32 };

const HEADER = {
  ...object(
    {
      format: { const: FORMAT },
      supervision_id: text,
      created_at: text,
      kind: {},
      config_commitment: text,
      creator: COMMITTED,
      content: object({}, { creator: SENDER }),
      salts: object({}, { creator: salt }),
      head: text,
    },
    { config: {}, config_salt: salt }
  ),
  dependentRequired: { config: ['config_salt'], config_salt: ['config'] },
};

const CANDIDATE = object({ ...EVIDENCE, withdrawn_by: WITHDRAWAL });

/** Every field the core writes, and no other. */
const RECORD = object({
  supervision_id: text,
  generation: count,
  event: object({
    id_commitment: orNull('string'),
    type: text,
    input_commitment: text,
    cause: {},
  }),
  principal: COMMITTED,
  evaluated_at: text,
  versions: object({
    evaluator: text,
    kind: object({ key: text, version: count, digest: text }),
    config_commitment: text,
  }),
  seen: SEEN,
  inputs: list(
    object({
      name: text,
      status: text,
      chosen: list(text),
      deadline: orNull('string'),
      candidates: list(CANDIDATE),
    })
  ),
  decision: object({
    status: text,
    meaning: text,
    effect: text,
    reason: text,
    state_from: text,
    state_to: text,
    rule_id: orNull('string'),
    action_commitment: orNull('string'),
    action_until: orNull('string'),
    wake_at: orNull('string'),
  }),
  stop: STOP,
  memory_commitment: text,
  prev: text,
  digest: text,
});

const BODY = object({ ...SAID, withdraws: orNull('string') });

const ENTRY = object({
  record: RECORD,
  content: object(
    {},
    {
      event_id: orNull('string'),
      input: {},
      principal: SENDER,
      action: orNull('object'),
      memory: { type: 'object' },
    }
  ),
  salts: object(
    {},
    Object.fromEntries(
      SALTED.map((name) => {
        return [name, salt];
      })
    )
  ),
  observations: list(
    object(
      { observation_id: text },
      { body: BODY, salt, observer: OBSERVER, observer_salt: salt }
    )
  ),
});

export const readHeader = compileSchema<AuditHeader>(HEADER);

export const readEntry = compileSchema<AuditEntry>(ENTRY);

export const readSalt = (hex: string): Uint8Array => {
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new RangeError('a salt is 32 hexadecimal digits');
  }
  return Uint8Array.from({ length: 16 }, (_, index) => {
    return Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  });
};

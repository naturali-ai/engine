import type { JsonObject, JsonValue } from '../json';
import { compileSchema } from '../schema';
import type { ObservationBody } from '../supervision/commitments';
import type { Salts, SupervisionRecord } from '../supervision/record';
import type { Memory, Observation, Sender } from '../supervision/types';

/** What a supervision starts from, and the digest of its last record. */
export type AuditHeader = {
  format: 'supervision/1';
  supervision_id: string;
  created_at: string;
  kind: JsonValue;
  config: JsonValue;
  /** In hexadecimal, as every salt here. */
  config_salt: string;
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
  /** Those its inputs name, once each. */
  observations: StoredObservation[];
};

const object = (required: JsonObject, optional: JsonObject = {}) => {
  return {
    type: 'object',
    required: Object.keys(required),
    properties: { ...required, ...optional },
    additionalProperties: false,
  };
};

const text = { type: 'string' };
const count = { type: 'integer', minimum: 0 };
const anyObject = { type: 'object' };
const salt = { type: 'string', minLength: 32, maxLength: 32 };
const nature = { enum: ['agent', 'human', 'service'] };

const orNull = (type: string) => {
  return { type: [type, 'null'] };
};

const list = (items: JsonObject) => {
  return { type: 'array', items };
};

const HEADER = object({
  format: { const: 'supervision/1' },
  supervision_id: text,
  created_at: text,
  kind: {},
  config: {},
  config_salt: salt,
  head: text,
});

const CANDIDATE = object({
  observation_id: text,
  stream_seq: count,
  value_commitment: text,
  observer: object({ kind: nature, commitment: text }),
  withdrawn_by: orNull('string'),
});

/** Every field the core writes, and no other. */
const RECORD = object({
  supervision_id: text,
  generation: count,
  event: object(
    { type: text, input_commitment: text, cause: {} },
    { id_commitment: text }
  ),
  request_digest: text,
  principal: object({ kind: nature, commitment: text }),
  evaluated_at: text,
  versions: object({
    control: text,
    kind: object({ key: text, version: count, digest: text }),
    config_digest: text,
  }),
  seen: { type: 'object', additionalProperties: count },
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
    reason: text,
    state_from: text,
    state_to: text,
    rule_id: orNull('string'),
    action_commitment: orNull('string'),
    wake_at: orNull('string'),
  }),
  stop: { ...object({ id: text }), type: ['object', 'null'] },
  memory_commitment: text,
  prev: text,
  digest: text,
});

const BODY = object({
  observation_id: text,
  stream_id: text,
  stream_seq: count,
  subject: text,
  name: text,
  revision: orNull('string'),
  value: {},
  observed_at: text,
  recorded_at: text,
  valid_until: orNull('string'),
  causation: orNull('string'),
  withdraws: orNull('string'),
});

const who = { type: text, id: text, kind: nature, identity: text };

const ENTRY = object({
  record: RECORD,
  content: object(
    {},
    {
      event_id: orNull('string'),
      input: {},
      principal: object({ ...who, acts_for: {} }),
      action: orNull('object'),
      memory: anyObject,
    }
  ),
  salts: object(
    {},
    {
      event_id: salt,
      request: salt,
      input: salt,
      principal: salt,
      action: salt,
      memory: salt,
    }
  ),
  observations: list(
    object(
      { observation_id: text },
      { body: BODY, salt, observer: object(who), observer_salt: salt }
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

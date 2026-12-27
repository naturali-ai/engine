import type { JsonObject } from '../json';
import { PRINCIPAL_KINDS } from '../kind/types';
import { compileSchema } from '../schema';
import type { Observation, Seen, SupervisionEvent } from './types';

/**
 * What a step takes and an audit reads, each said once: no decision is made of
 * what the audit of it would refuse.
 */
export const object = (required: JsonObject, optional: JsonObject = {}) => {
  return {
    type: 'object',
    required: Object.keys(required),
    properties: { ...required, ...optional },
    additionalProperties: false,
  };
};

export const text = { type: 'string' };
export const count = { type: 'integer', minimum: 0 };
/** A stream counts its observations from one. */
export const place = { type: 'integer', minimum: 1 };
const nature = { enum: [...PRINCIPAL_KINDS] };

export const orNull = (type: string) => {
  return { type: [type, 'null'] };
};

export const list = (items: JsonObject) => {
  return { type: 'array', items };
};

const who = { type: text, id: text, kind: nature, identity: text };

export const OBSERVER = object(who);

export const SENDER = object({ ...who, acts_for: {} });

export const COMMITTED = object({ kind: nature, commitment: text });

export const EVIDENCE = {
  observation_id: text,
  stream_seq: place,
  commitment: text,
  observer: COMMITTED,
};

/** What became of an observation before the decision. */
export const FATE = {
  redacted: { type: 'boolean' },
  withdrawn_by: { ...object(EVIDENCE), type: ['object', 'null'] },
};

/** The highest place of each stream, or none yet. */
export const SEEN = { type: 'object', additionalProperties: count };

export const STOP = { ...object({ id: text }), type: ['object', 'null'] };

/** What an observation says, and its place in the stream. */
export const SAID = {
  observation_id: text,
  stream_id: text,
  stream_seq: place,
  subject: text,
  name: text,
  revision: orNull('string'),
  value: {},
  observed_at: text,
  recorded_at: text,
  valid_until: orNull('string'),
  causation: orNull('string'),
};

const OBSERVATION = object({
  ...SAID,
  ...FATE,
  observer: OBSERVER,
  value_commitment: text,
  observer_commitment: text,
});

/** What a host tells a step of the world, but for the time. */
export type Request = {
  event: SupervisionEvent;
  /**
   * What the host found for each of `inputQueries`, by the name of the input.
   */
  candidates: Record<string, Observation[]>;
  seen: Seen;
  /** The active stop of the project. */
  stop: { id: string } | null;
};

export const readRequest = compileSchema<Request>(
  object({
    event: object({
      id: orNull('string'),
      type: text,
      input: {},
      cause: {},
      principal: SENDER,
    }),
    candidates: { type: 'object', additionalProperties: list(OBSERVATION) },
    seen: SEEN,
    stop: STOP,
  })
);

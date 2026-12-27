import type { JsonObject } from '../json';
import { compileSchema } from '../schema';
import { MAX_SECONDS } from '../time';
import type { KindProblem } from './problem';
import { EVALUATOR, FORMAT, type Kind, PRINCIPAL_KINDS, WORDS } from './types';

const NAME = '^[A-Za-z][A-Za-z0-9_-]{0,63}$';

const ANY = {};

/** Of 64 streams each, so that a record that names them all can be written. */
const MAX_INPUTS = 16;

/** What a database integer holds. */
const MAX_VERSION = 2 ** 31 - 1;

const TEXT = { type: 'string', minLength: 1, maxLength: 1024 };

const ID = {
  type: 'string',
  maxLength: 64,
  pattern: '^[a-z][a-z0-9]*(-[a-z0-9]+)*$',
};

const NAMED = { type: 'string', pattern: NAME };

/** ajv compares objects by calling their `valueOf`, which a value may hold. */
const SCALAR = { type: ['boolean', 'null', 'number', 'string'] };

const TYPE = {
  type: 'string',
  enum: ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'],
};

const COUNT = { type: 'integer', minimum: 0 };

const record = (args: JsonObject): JsonObject => {
  return { type: 'object', additionalProperties: false, ...args };
};

const mapOf = (args: { of: JsonObject; max: number }): JsonObject => {
  return {
    type: 'object',
    maxProperties: args.max,
    propertyNames: { pattern: NAME },
    additionalProperties: args.of,
  };
};

const listOf = (args: { of: JsonObject; max: number }): JsonObject => {
  return { type: 'array', maxItems: args.max, items: args.of };
};

const EXPRESSIONS = mapOf({ of: ANY, max: 256 });

const MEANING = { type: 'string', enum: [...WORDS.meaning] };

const OUTCOME = { status: NAMED, reason: NAMED, to: NAMED };

const ROW = { id: ID, when: ANY, ...OUTCOME };

/**
 * The keywords of JSON Schema 2020-12 a kind may use. Every path of a value is
 * readable from `properties`, and a value is checked in time proportional to
 * its size: no pattern, no uniqueness, no reference, no whole object to
 * compare.
 */
const SCHEMA_KEYWORDS: JsonObject = {
  type: {
    if: { type: 'array' },
    then: { minItems: 1, uniqueItems: true, items: TYPE },
    else: TYPE,
  },
  title: TEXT,
  description: TEXT,
  enum: { type: 'array', minItems: 1, maxItems: 256, items: SCALAR },
  const: SCALAR,
  properties: mapOf({ of: { $ref: '#/$defs/schema' }, max: 256 }),
  required: { type: 'array', uniqueItems: true, items: NAMED, maxItems: 256 },
  additionalProperties: { type: 'boolean' },
  items: { $ref: '#/$defs/schema' },
  minItems: COUNT,
  maxItems: COUNT,
  minLength: COUNT,
  maxLength: COUNT,
  minimum: { type: 'number' },
  maximum: { type: 'number' },
  exclusiveMinimum: { type: 'number' },
  exclusiveMaximum: { type: 'number' },
};

const OBJECT_SCHEMA = {
  $ref: '#/$defs/schema',
  required: ['type', 'properties'],
  properties: { type: { const: 'object' } },
};

/** A config says what it supervises and who may do what. */
const CONFIG_SCHEMA = {
  allOf: [
    OBJECT_SCHEMA,
    {
      required: ['required'],
      properties: {
        properties: { required: ['subject', 'roles'] },
        required: {
          allOf: [
            { contains: { const: 'subject' } },
            { contains: { const: 'roles' } },
          ],
        },
      },
    },
  ],
};

const ROLE = {
  ...record({
    required: ['class'],
    properties: {
      class: { enum: [...WORDS.role] },
      events: { ...listOf({ of: NAMED, max: 64 }), uniqueItems: true },
      principal_kind: {
        ...listOf({
          of: { type: 'string', enum: [...PRINCIPAL_KINDS] },
          max: PRINCIPAL_KINDS.length,
        }),
        minItems: 1,
        uniqueItems: true,
      },
    },
  }),
  if: { properties: { class: { const: 'actor' } } },
  then: {
    required: ['events', 'principal_kind'],
    properties: { events: { minItems: 1 } },
  },
  else: {
    properties: { events: false },
    if: { properties: { class: { const: 'executor' } } },
    then: { properties: { principal_kind: false } },
    else: { required: ['principal_kind'] },
  },
};

/** The host sends a clock, and always with no input. */
const EVENT = {
  ...record({
    required: ['class'],
    properties: { class: { enum: [...WORDS.event] }, input: OBJECT_SCHEMA },
  }),
  if: { properties: { class: { const: 'clock' } } },
  then: { properties: { input: false } },
};

const INPUT = record({
  required: ['name', 'observation', 'observer', 'since', 'pick'],
  properties: {
    name: NAMED,
    observation: record({
      required: ['subject', 'name'],
      properties: {
        subject: ANY,
        name: { type: 'string', pattern: '^[a-z][a-z0-9.-]{0,127}$' },
        revision: ANY,
      },
    }),
    observer: NAMED,
    since: { enum: [...WORDS.since] },
    causation: { const: true },
    max_age: { type: 'integer', minimum: 1, maximum: MAX_SECONDS },
    pick: { enum: [...WORDS.pick] },
  },
});

const HANDLER = record({
  required: ['rows'],
  properties: {
    needs: { ...listOf({ of: NAMED, max: MAX_INPUTS }), uniqueItems: true },
    on_missing: record({
      required: ['status', 'reason'],
      properties: OUTCOME,
    }),
    rows: {
      ...listOf({
        of: {
          ...record({
            required: ['id', 'when', 'status', 'reason'],
            properties: {
              ...ROW,
              action: EXPRESSIONS,
              set: EXPRESSIONS,
              settle: { const: true },
            },
          }),
          not: { required: ['action', 'settle'] },
        },
        max: 128,
      }),
      minItems: 1,
    },
  },
});

const STATE = record({
  required: ['on'],
  properties: {
    confirm: listOf({
      of: record({ required: Object.keys(ROW), properties: ROW }),
      max: 128,
    }),
    timeout: record({
      required: ['after', 'status', 'reason', 'to'],
      properties: { after: ANY, ...OUTCOME },
    }),
    on: mapOf({ of: HANDLER, max: 64 }),
  },
});

const KIND: JsonObject = {
  ...record({
    required: [
      'format',
      'key',
      'version',
      'evaluator',
      'config',
      'roles',
      'events',
      'statuses',
      'reasons',
      'inputs',
      'memory',
      'machine',
    ],
    properties: {
      format: { const: FORMAT },
      key: ID,
      version: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_VERSION,
      },
      evaluator: { const: EVALUATOR },
      config: CONFIG_SCHEMA,
      config_invariants: listOf({ of: ANY, max: 128 }),
      roles: mapOf({ of: ROLE, max: 64 }),
      events: mapOf({ of: EVENT, max: 64 }),
      statuses: mapOf({ of: MEANING, max: 64 }),
      reasons: mapOf({ of: TEXT, max: 1024 }),
      inputs: listOf({ of: INPUT, max: MAX_INPUTS }),
      memory: record({
        required: ['schema', 'initial', 'max_bytes'],
        properties: {
          schema: OBJECT_SCHEMA,
          initial: EXPRESSIONS,
          max_bytes: { type: 'integer', minimum: 2, maximum: 65536 },
        },
      }),
      machine: record({
        required: ['initial', 'states'],
        properties: {
          initial: NAMED,
          states: mapOf({ of: STATE, max: 64 }),
          default: mapOf({ of: HANDLER, max: 64 }),
        },
      }),
    },
  }),
  $defs: {
    schema: record({ properties: SCHEMA_KEYWORDS }),
  },
};

const readKind = compileSchema<Kind>(KIND);

/**
 * The kind as its format reads it, or the first place where it does not.
 */
export const readFormat = (
  value: unknown
): { kind: Kind; problems: [] } | { kind: null; problems: KindProblem[] } => {
  const read = readKind(value);
  if (read.value !== null) return { kind: read.value, problems: [] };
  return {
    kind: null,
    problems: read.mismatches.map((mismatch) => {
      return { code: 'bad_format', ...mismatch };
    }),
  };
};

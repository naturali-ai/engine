// tests/mocks/schemaValue.mjs answers a `response_format` schema with a value
// the server's own validator accepts.
//
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { schemaValue } from '../mocks/schemaValue.mjs';

const ROOT = new URL('../..', import.meta.url).pathname;
const require = createRequire(join(ROOT, 'packages/server/package.json'));
const { Ajv2020 } = require('ajv/dist/2020');
const addFormats = require('ajv-formats').default;

const ajv = addFormats(new Ajv2020({ strict: false }));

const object = (properties, required = Object.keys(properties)) => {
  return { type: 'object', properties, required };
};

const CLASSIFICATION = object({
  category: { type: 'string', enum: ['refund', 'question'] },
  refund_amount: { type: 'number' },
});

const VALID = {
  nested: object({
    customer: object({ name: { type: 'string', minLength: 3 } }),
    tags: {
      type: 'array',
      minItems: 2,
      maxItems: 3,
      items: { type: 'string', enum: ['a', 'b'] },
    },
  }),
  bounds: object({
    score: { type: 'number', minimum: 0.2, maximum: 0.9 },
    count: { type: 'integer', exclusiveMinimum: 4 },
    code: { type: 'string', minLength: 90, maxLength: 95 },
    flag: { type: 'boolean' },
    fixed: { const: 'v1' },
    nothing: { type: 'null' },
  }),
  unions: object({
    maybe: { type: ['null', 'string'] },
    either: { anyOf: [{ type: 'null' }, { type: 'integer' }] },
    one: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
    both: { allOf: [object({ a: { type: 'string' } }), object({ b: {} })] },
  }),
  references: {
    ...object({ item: { $ref: '#/$defs/item' } }),
    $defs: { item: object({ due: { type: 'string', format: 'date' } }) },
  },
  root_array: { type: 'array', items: CLASSIFICATION },
};

const valueOf = (schema, text = 'Order 1042', instructions = '') => {
  return schemaValue({ schema, text, instructions });
};

describe('schemaValue', () => {
  for (const [name, schema] of Object.entries(VALID)) {
    test(`${name}: the value validates`, () => {
      const validate = ajv.compile(schema);
      const value = valueOf(schema);
      assert.ok(
        validate(value),
        `${JSON.stringify(value)} ${ajv.errorsText(validate.errors)}`
      );
    });
  }

  test('the prompt decides an enum and an amount', () => {
    const instructions =
      'category is refund when money is asked back, otherwise question.';
    assert.deepEqual(
      valueOf(CLASSIFICATION, 'It cost $40. Please refund $60.', instructions),
      { category: 'refund', refund_amount: 60 }
    );
    assert.deepEqual(
      valueOf(CLASSIFICATION, 'Do you ship to Canada?', instructions),
      { category: 'question', refund_amount: 0 }
    );
  });

  test("a number the prompt's JSON template offers options for takes the first", () => {
    const verdict = object({
      score: { type: 'number', minimum: 0, maximum: 1 },
      reasoning: { type: 'string' },
    });
    const text =
      'Reply with only JSON: {"score": <1, 0.5 or 0>, "reasoning": "<one sentence>"}. Draft: sorry, a refund is on its way.';
    assert.equal(valueOf(verdict, text).score, 1);
  });

  test('an enum outranks a pattern it contradicts', () => {
    assert.equal(valueOf({ enum: ['ok'], pattern: '^zzz$' }), 'ok');
  });

  test('a constraint it cannot honor is refused by name', () => {
    assert.throws(() => {
      return valueOf(object({ sku: { type: 'string', pattern: '^A' } }));
    }, /pattern/);
    assert.throws(() => {
      return valueOf({ type: 'object', patternProperties: {} });
    }, /patternProperties/);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CONDITION_OPERATORS } from '@ttoss/iam';
import { load } from 'js-yaml';

/**
 * The SDK's `PolicyDocument` type is generated from this schema, so it refuses
 * at compile time only the conditions the schema declares closed: exactly the
 * operators the policy write accepts, each block a map of string values.
 */

const SPEC = join(__dirname, '../../../../src/rest/openapi/v1/policies.yaml');

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const schemas = (): Record<string, unknown> => {
  const spec = load(readFileSync(SPEC, 'utf-8'));
  if (!isRecord(spec) || !isRecord(spec.components)) throw new Error(SPEC);
  const { schemas: found } = spec.components;
  if (!isRecord(found)) throw new Error(SPEC);
  return found;
};

const conditionSchema = (): Record<string, unknown> => {
  const statement = schemas().PolicyStatement;
  if (!isRecord(statement) || !isRecord(statement.properties)) {
    throw new Error('PolicyStatement has no properties');
  }
  const { condition } = statement.properties;
  if (!isRecord(condition)) throw new Error('PolicyStatement has no condition');
  return condition;
};

describe('policy statement condition in the spec', () => {
  test('declares exactly the operators the policy write accepts, closed', () => {
    const condition = conditionSchema();
    expect(condition.additionalProperties).toBe(false);
    expect(Object.keys(condition.properties ?? {}).sort()).toEqual(
      [...CONDITION_OPERATORS].sort()
    );
  });

  test('types every operator block as a map of strings', () => {
    const { properties } = conditionSchema();
    if (!isRecord(properties)) throw new Error('condition has no properties');
    for (const block of Object.values(properties)) {
      expect(block).toEqual({
        $ref: '#/components/schemas/PolicyConditionBlock',
      });
    }
    const shared = schemas().PolicyConditionBlock;
    expect(isRecord(shared) && shared.additionalProperties).toEqual({
      type: 'string',
    });
  });
});

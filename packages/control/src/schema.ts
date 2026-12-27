import {
  Ajv2020,
  type ErrorObject,
  type ValidateFunction,
} from 'ajv/dist/2020.js';

import type { PathShape } from './expr/check';
import { isJsonObject, type JsonObject, type JsonValue } from './json';

/** `ownProperties`: a name every object inherits is never a value it has. */
const createAjv = (): Ajv2020 => {
  return new Ajv2020({
    ownProperties: true,
    strict: false,
    validateSchema: false,
  });
};

export type Mismatch = { at: string; message: string };

export const pointerStep = (name: string): string => {
  return `/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
};

/** Points at the key itself where ajv points at the object that holds it. */
const readError = (error: ErrorObject): Mismatch => {
  const { additionalProperty, missingProperty, propertyName } = error.params;
  const name: unknown = additionalProperty ?? missingProperty ?? propertyName;
  const step = typeof name === 'string' ? pointerStep(name) : '';
  const message =
    error.keyword === 'const'
      ? `must be ${JSON.stringify(error.params.allowedValue)}`
      : (error.message ?? error.keyword);
  return { at: `${error.instancePath}${step}`, message };
};

/** Compiling takes far longer than checking, and a published kind never changes. */
const validators = new WeakMap<JsonObject, ValidateFunction>();

const validatorOf = (schema: JsonObject): ValidateFunction => {
  const known = validators.get(schema);
  if (known) return known;
  const validate = createAjv().compile(schema);
  validators.set(schema, validate);
  return validate;
};

/**
 * Answers the first mismatch only: a small value may have millions, and each
 * repeats the whole path to it.
 */
export const compileSchema = <T = unknown>(schema: JsonObject) => {
  const validate = validatorOf(schema) as ValidateFunction<T>;
  return (
    value: unknown
  ): { value: T; mismatches: [] } | { value: null; mismatches: Mismatch[] } => {
    if (validate(value)) return { value, mismatches: [] };
    const errors = (validate.errors ?? []).filter((error) => {
      // Each repeats the error of the branch or of the name it applies.
      return error.keyword !== 'if' && error.propertyName === undefined;
    });
    return { value: null, mismatches: errors.map(readError) };
  };
};

export const propertiesOf = (schema: JsonObject): JsonObject | undefined => {
  return isJsonObject(schema.properties) ? schema.properties : undefined;
};

/** The schemas one holds, with itself, and the names and values they list. */
export const costOfSchema = (schema: JsonValue | undefined): number => {
  if (!isJsonObject(schema)) return 0;
  const parts = [...Object.values(propertiesOf(schema) ?? {}), schema.items];
  const listed = [schema.required ?? [], schema.enum ?? []].flat();
  return parts.reduce<number>((total, part) => {
    return total + costOfSchema(part);
  }, 1 + listed.length);
};

/** The paths a value of this schema has, for `checkExpression`. */
export const shapeOf = (schema: JsonValue | undefined): PathShape => {
  if (!isJsonObject(schema)) return 'any';
  const properties = propertiesOf(schema);
  if (properties) {
    return Object.fromEntries(
      Object.entries(properties).map(([name, property]) => {
        return [name, shapeOf(property)];
      })
    );
  }
  const types = [schema.type ?? 'object'].flat();
  return types.includes('object') ? 'any' : 'leaf';
};

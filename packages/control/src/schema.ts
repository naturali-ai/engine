import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';

import type { PathShape } from './expr/check';
import { isJsonObject, type JsonObject, type JsonValue } from './json';

/** `ownProperties`: a name every object inherits is never a value it has. */
const createAjv = (allErrors: boolean): Ajv2020 => {
  return new Ajv2020({
    allErrors,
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
  return {
    at: `${error.instancePath}${step}`,
    message: error.message ?? error.keyword,
  };
};

/**
 * Answers the first mismatch: a small value may have millions, one for each
 * item and name. `allErrors` is for a schema that bounds them itself.
 */
export const compileSchema = <T = unknown>(
  schema: JsonObject,
  { allErrors = false }: { allErrors?: boolean } = {}
) => {
  const validate = createAjv(allErrors).compile<T>(schema);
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

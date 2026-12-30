import {
  Ajv2020,
  type ErrorObject,
  type ValidateFunction,
} from 'ajv/dist/2020.js';

import type { PathShape } from './expr/check';
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  measureJson,
} from './json';

/** `ownProperties`: a name every object inherits is never a value it has. */
const createAjv = (): Ajv2020 => {
  return new Ajv2020({
    ownProperties: true,
    strict: false,
    validateSchema: false,
    verbose: true,
  });
};

export type Mismatch = { at: string; message: string };

export const pointerStep = (name: string): string => {
  return `/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
};

/** Of these, ajv does not say what it asks for. */
const RESTATED = ['const', 'contains', 'enum', 'not', 'propertyNames'];

const messageOf = ({ keyword, schema, message }: ErrorObject): string => {
  if (keyword === 'false schema') return 'must not be here';
  const said = message ?? keyword;
  if (!RESTATED.includes(keyword)) return said;
  return `${said}: ${JSON.stringify(schema)}`;
};

/** Points at the key itself where ajv points at the object that holds it. */
const readError = (error: ErrorObject): Mismatch => {
  const { additionalProperty, missingProperty, propertyName } = error.params;
  const name: unknown = additionalProperty ?? missingProperty ?? propertyName;
  const step = typeof name === 'string' ? pointerStep(name) : '';
  return { at: `${error.instancePath}${step}`, message: messageOf(error) };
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
    // The last tells the whole mistake, but for an `if`, which repeats it.
    const errors = (validate.errors ?? []).filter(({ keyword }) => {
      return keyword !== 'if';
    });
    return { value: null, mismatches: errors.slice(-1).map(readError) };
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

/** The most bytes of the canonical JSON of a value the schema lets in. */
export const bytesOfSchema = (schema: JsonValue | undefined): number => {
  if (!isJsonObject(schema)) return Infinity;
  const listed = schema.enum ?? schema.const;
  if (listed !== undefined) {
    const size = measureJson(listed);
    return 'bytes' in size ? size.bytes : Infinity;
  }
  const { maxLength, maxItems, items, additionalProperties } = schema;
  const bytesOfType = (type: unknown): number => {
    // A control character takes six bytes, the most a code point may.
    if (type === 'string') return 2 + 6 * Number(maxLength ?? Infinity);
    if (type === 'array') {
      if (maxItems === 0) return 2;
      return 2 + Number(maxItems ?? Infinity) * (1 + bytesOfSchema(items));
    }
    if (type === 'object') {
      if (additionalProperties !== false) return Infinity;
      return Object.entries(propertiesOf(schema) ?? {}).reduce<number>(
        (total, [name, property]) => {
          return total + name.length + 4 + bytesOfSchema(property);
        },
        2
      );
    }
    // No number, boolean or `null` is longer written than this.
    return type === undefined ? Infinity : 25;
  };
  return Math.max(...[schema.type].flat().map(bytesOfType));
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

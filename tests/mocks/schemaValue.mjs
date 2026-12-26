// A deterministic value for a JSON Schema, read from the prompt where the
// schema leaves a choice. A constraint it cannot honor throws, so a caller
// never receives an answer that silently violates its schema.

export class UnsupportedSchemaError extends Error {}

/** Keywords that restrict nothing, or that the builders below honor. */
const HONORED_KEYWORDS = new Set([
  '$defs',
  '$id',
  '$ref',
  '$schema',
  'additionalProperties',
  'allOf',
  'anyOf',
  'const',
  'default',
  'definitions',
  'description',
  'enum',
  'examples',
  'exclusiveMaximum',
  'exclusiveMinimum',
  'format',
  'items',
  'maxItems',
  'maxLength',
  'maximum',
  'minItems',
  'minLength',
  'minimum',
  'oneOf',
  'properties',
  'propertyOrdering',
  'required',
  'title',
  'type',
]);

const STRING_BY_FORMAT = {
  date: '2026-01-01',
  'date-time': '2026-01-01T00:00:00Z',
  email: 'user@example.com',
  uri: 'https://example.com',
  uuid: '00000000-0000-4000-8000-000000000000',
};

const TEXT_EXCERPT = 60;
const MAX_DEPTH = 32;

const assertHonored = (schema) => {
  const unknown = Object.keys(schema).find((keyword) => {
    return !HONORED_KEYWORDS.has(keyword);
  });
  if (unknown) {
    throw new UnsupportedSchemaError(
      `the schema keyword "${unknown}" is not supported`
    );
  }
};

const mentions = (text, option) => {
  const escaped = String(option).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\W)${escaped}($|\\W)`, 'i').test(text);
};

/** The option the prompt names, the instructions default to, or the first. */
const enumValue = ({ schema, text, instructions }) => {
  const named = schema.enum.find((option) => {
    return mentions(text, option);
  });
  const otherwise = schema.enum.find((option) => {
    return mentions(instructions, `otherwise ${option}`);
  });
  return named ?? otherwise ?? schema.enum[0];
};

/** The first option of the prompt's `"name": <a, b or c>` template, if any. */
const templatedOption = ({ text, instructions, name }) => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const options = `${instructions}\n${text}`.match(
    new RegExp(`"${escaped}"\\s*:\\s*<([^>]*)>`)
  )?.[1];
  return Number(options?.split(/,| or /)[0].trim());
};

/**
 * The prompt's templated option, else its last amount of money, else 0,
 * moved into the bounds.
 */
const numberValue = ({ schema, text, instructions, name }) => {
  const step = schema.type === 'integer' ? 1 : 0.001;
  const min =
    schema.exclusiveMinimum === undefined
      ? (schema.minimum ?? -Infinity)
      : schema.exclusiveMinimum + step;
  const max =
    schema.exclusiveMaximum === undefined
      ? (schema.maximum ?? Infinity)
      : schema.exclusiveMaximum - step;
  const option = templatedOption({ text, instructions, name });
  const amount = Number([...text.matchAll(/\$(\d+(?:\.\d+)?)/g)].at(-1)?.[1]);
  const wanted = Math.min(
    Math.max((Number.isNaN(option) ? amount : option) || 0, min),
    max
  );
  return schema.type === 'integer' ? Math.ceil(wanted) : wanted;
};

const stringValue = ({ schema, text, name }) => {
  if (schema.format) {
    if (!Object.hasOwn(STRING_BY_FORMAT, schema.format)) {
      throw new UnsupportedSchemaError(
        `the string format "${schema.format}" is not supported`
      );
    }
    return STRING_BY_FORMAT[schema.format];
  }
  return `${name} for: ${text.slice(0, TEXT_EXCERPT)}`
    .padEnd(schema.minLength ?? 0, '.')
    .slice(0, schema.maxLength ?? Infinity);
};

const arrayValue = (args) => {
  const { schema } = args;
  const wanted = Math.max(schema.minItems ?? 0, 1);
  return Array.from(
    { length: Math.min(wanted, schema.maxItems ?? wanted) },
    () => {
      return build({ ...args, schema: schema.items ?? {} });
    }
  );
};

const objectValue = (args) => {
  const properties = args.schema.properties ?? {};
  const names = args.schema.required?.length
    ? args.schema.required
    : Object.keys(properties);
  return Object.fromEntries(
    names.map((name) => {
      return [name, build({ ...args, schema: properties[name] ?? {}, name })];
    })
  );
};

const BUILDER_BY_TYPE = {
  array: arrayValue,
  boolean: () => {
    return true;
  },
  integer: numberValue,
  null: () => {
    return null;
  },
  number: numberValue,
  object: objectValue,
  string: stringValue,
};

const dereference = ({ root, ref }) => {
  const target = ref
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .reduce((node, key) => {
      return node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')];
    }, root);
  if (!ref.startsWith('#') || !target) {
    throw new UnsupportedSchemaError(`the $ref "${ref}" does not resolve`);
  }
  return target;
};

const mergeAll = ({ schema, root }) => {
  const { allOf, ...own } = schema;
  return [own, ...allOf].reduce((merged, part) => {
    const next = part.$ref ? dereference({ root, ref: part.$ref }) : part;
    return {
      ...merged,
      ...next,
      properties: { ...merged.properties, ...next.properties },
      required: [...(merged.required ?? []), ...(next.required ?? [])],
    };
  }, {});
};

const isNull = (schema) => {
  return schema.type === 'null';
};

/** The schema with references, unions and `allOf` resolved to one branch. */
const resolve = ({ schema, root }) => {
  if (schema.$ref) {
    return dereference({ root, ref: schema.$ref });
  }
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches) {
    return (
      branches.find((branch) => {
        return !isNull(branch);
      }) ?? branches[0]
    );
  }
  return schema.allOf ? mergeAll({ schema, root }) : schema;
};

const typeOf = (schema) => {
  if (Array.isArray(schema.type)) {
    return (
      schema.type.find((type) => {
        return type !== 'null';
      }) ?? 'null'
    );
  }
  return schema.type ?? (schema.properties ? 'object' : 'string');
};

const build = (args) => {
  const depth = args.depth + 1;
  if (depth > MAX_DEPTH) {
    throw new UnsupportedSchemaError('the schema requires itself');
  }
  const { schema } = args;
  if (schema.const !== undefined) {
    return schema.const;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return enumValue(args);
  }
  assertHonored(schema);
  const resolved = resolve(args);
  if (resolved !== schema) {
    return build({ ...args, schema: resolved, depth });
  }
  const type = typeOf(schema);
  return BUILDER_BY_TYPE[type]({ ...args, schema: { ...schema, type }, depth });
};

/** A value of `schema`, chosen from `text` and `instructions`. */
export const schemaValue = (args) => {
  const { schema, text, instructions } = args;
  return build({
    schema,
    root: schema,
    text,
    instructions,
    name: 'answer',
    depth: 0,
  });
};

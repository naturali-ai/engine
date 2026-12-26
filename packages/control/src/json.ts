export type JsonObject = { [key: string]: JsonValue };

export type JsonValue =
  null | boolean | number | string | JsonValue[] | JsonObject;

export const isJsonObject = (value: unknown): value is JsonObject => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/** The value has no canonical form, so it cannot be compared or digested. */
export class CanonicalJsonError extends TypeError {
  override readonly name = 'CanonicalJsonError';
}

/** A database keeps neither a lone surrogate nor U+0000 as it was written. */
export const isText = (value: string): boolean => {
  return value.isWellFormed() && !value.includes('\u0000');
};

const MAX_DEPTH = 64;

/** Far above any observation or memory, and far below what a string can hold. */
export const MAX_CANONICAL_LENGTH = 2 ** 20;

/** In the order of the canonical form: by UTF-16 code units. */
export const canonicalKeys = (value: JsonObject): string[] => {
  return Object.keys(value).sort();
};

type Writer = { text: string };

const reserve = (args: { writer: Writer; length: number }): void => {
  if (args.writer.text.length + args.length > MAX_CANONICAL_LENGTH) {
    throw new CanonicalJsonError(
      `canonical JSON has at most ${MAX_CANONICAL_LENGTH} characters`
    );
  }
};

const append = (args: { writer: Writer; text: string }): void => {
  const { writer, text } = args;
  reserve({ writer, length: text.length });
  writer.text += text;
};

const writeScalar = (args: {
  writer: Writer;
  value: null | boolean | number | string;
}): void => {
  const { writer, value } = args;
  if (typeof value === 'string') {
    reserve({ writer, length: value.length });
    if (!isText(value)) {
      throw new CanonicalJsonError(
        'canonical JSON has neither a lone surrogate nor U+0000'
      );
    }
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new CanonicalJsonError('canonical JSON has only finite numbers');
  }
  append({ writer, text: JSON.stringify(value) });
};

const write = (args: {
  writer: Writer;
  value: JsonValue;
  depth: number;
}): void => {
  const { writer, value, depth } = args;
  if (typeof value !== 'object' || value === null) {
    writeScalar({ writer, value });
    return;
  }
  if (depth > MAX_DEPTH) {
    throw new CanonicalJsonError(
      `canonical JSON nests at most ${MAX_DEPTH} levels`
    );
  }
  if (Array.isArray(value)) {
    append({ writer, text: '[' });
    for (const [index, item] of value.entries()) {
      if (index > 0) append({ writer, text: ',' });
      write({ writer, value: item, depth: depth + 1 });
    }
    append({ writer, text: ']' });
    return;
  }
  append({ writer, text: '{' });
  for (const [index, key] of canonicalKeys(value).entries()) {
    if (index > 0) append({ writer, text: ',' });
    writeScalar({ writer, value: key });
    append({ writer, text: ':' });
    write({ writer, value: value[key], depth: depth + 1 });
  }
  append({ writer, text: '}' });
};

/** RFC 8785: the one byte sequence of a JSON value. */
export const canonicalJson = (value: JsonValue): string => {
  const writer: Writer = { text: '' };
  write({ writer, value, depth: 1 });
  return writer.text;
};

/** The bytes a value takes, or why it has no canonical form. */
export const measureJson = (
  value: JsonValue
): { bytes: number } | { error: string } => {
  try {
    return { bytes: new TextEncoder().encode(canonicalJson(value)).length };
  } catch (error) {
    if (!(error instanceof CanonicalJsonError)) throw error;
    return { error: error.message };
  }
};

export type JsonObject = { [key: string]: JsonValue };

export type JsonValue =
  null | boolean | number | string | JsonValue[] | JsonObject;

export const isJsonObject = (value: unknown): value is JsonObject => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/** The value has no canonical form, so it cannot be compared or digested. */
export class CanonicalJsonError extends TypeError {}

const MAX_DEPTH = 64;

const canonicalText = (value: string): string => {
  if (!value.isWellFormed()) {
    throw new CanonicalJsonError('canonical JSON has no lone surrogate');
  }
  return JSON.stringify(value);
};

const write = (args: { value: JsonValue; depth: number }): string => {
  const { value } = args;
  const depth = args.depth + 1;
  if (typeof value === 'string') return canonicalText(value);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new CanonicalJsonError('canonical JSON has only finite numbers');
  }
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  if (depth > MAX_DEPTH) {
    throw new CanonicalJsonError(
      `canonical JSON nests at most ${MAX_DEPTH} levels`
    );
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      return write({ value: item, depth });
    });
    return `[${items.join(',')}]`;
  }
  const members = Object.keys(value)
    .sort()
    .map((key) => {
      return `${canonicalText(key)}:${write({ value: value[key], depth })}`;
    });
  return `{${members.join(',')}}`;
};

/** RFC 8785: the one byte sequence of a JSON value. */
export const canonicalJson = (value: JsonValue): string => {
  return write({ value, depth: 0 });
};

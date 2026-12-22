export type JsonObject = { [key: string]: JsonValue };

export type JsonValue =
  null | boolean | number | string | JsonValue[] | JsonObject;

export const isJsonObject = (value: unknown): value is JsonObject => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const canonicalText = (value: string): string => {
  if (!value.isWellFormed()) {
    throw new TypeError('canonical JSON has no lone surrogate');
  }
  return JSON.stringify(value);
};

/** RFC 8785: the one byte sequence of a JSON value. */
export const canonicalJson = (value: JsonValue): string => {
  if (typeof value === 'string') return canonicalText(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('canonical JSON has only finite numbers');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isJsonObject(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => {
        return `${canonicalText(key)}:${canonicalJson(value[key])}`;
      });
    return `{${members.join(',')}}`;
  }
  return String(value);
};

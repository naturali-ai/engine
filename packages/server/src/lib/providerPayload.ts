import { isPlainObject } from './plainObject';

/** Reads of what a provider sent, whose shape nothing guarantees. */

type At = { value: unknown; key: string };

const at = ({ key, value }: At): unknown => {
  return isPlainObject(value) ? value[key] : undefined;
};

/** The object under `key`, empty where the provider sent none. */
export const recordAt = (args: At): Record<string, unknown> => {
  const found = at(args);
  return isPlainObject(found) ? found : {};
};

/** The text under `key`, a number written out; `null` where there is none. */
export const textAt = (args: At): string | null => {
  const found = at(args);
  if (typeof found === 'number') return String(found);
  return typeof found === 'string' ? found : null;
};

export const listAt = (args: At): unknown[] => {
  const found = at(args);
  return Array.isArray(found) ? found : [];
};

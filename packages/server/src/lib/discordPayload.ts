import { isPlainObject } from './plainObject';

/** Reads Discord's payloads, whose shape nothing guarantees. */

/** The object under `key`, empty where there is none. */
export const recordAt = (args: {
  value: unknown;
  key: string;
}): Record<string, unknown> => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return isPlainObject(found) ? found : {};
};

/** The text under `key`; `null` where there is none, or it is empty. */
export const textAt = (args: {
  value: unknown;
  key: string;
}): string | null => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return typeof found === 'string' && found !== '' ? found : null;
};

export const numberAt = (args: {
  value: unknown;
  key: string;
}): number | null => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return typeof found === 'number' ? found : null;
};

export const listAt = (args: { value: unknown; key: string }): unknown[] => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return Array.isArray(found) ? found : [];
};

/** The texts of a list, anything else in it left out. */
export const textsAt = (args: { value: unknown; key: string }): string[] => {
  return listAt(args).filter((item): item is string => {
    return typeof item === 'string';
  });
};

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

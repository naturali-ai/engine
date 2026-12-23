import { isPlainObject } from './plainObject';
import { listAt, recordAt, textAt as writtenAt } from './providerPayload';

export { listAt, recordAt };

/** Reads Discord's payloads. A text that is empty says as much as none. */
export const textAt = (args: {
  value: unknown;
  key: string;
}): string | null => {
  return writtenAt(args) || null;
};

export const numberAt = (args: {
  value: unknown;
  key: string;
}): number | null => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return typeof found === 'number' ? found : null;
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

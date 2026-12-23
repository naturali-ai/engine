import crypto from 'node:crypto';

import { isPlainObject } from 'src/lib/plainObject';

/** The object under `key`, empty where the provider sent none. */
export const recordAt = (args: {
  value: unknown;
  key: string;
}): Record<string, unknown> => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return isPlainObject(found) ? found : {};
};

/** The text under `key`, a number written out; `null` where there is none. */
export const textAt = (args: {
  value: unknown;
  key: string;
}): string | null => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  if (typeof found === 'number') return String(found);
  return typeof found === 'string' ? found : null;
};

export const listAt = (args: { value: unknown; key: string }): unknown[] => {
  const found = isPlainObject(args.value) ? args.value[args.key] : undefined;
  return Array.isArray(found) ? found : [];
};

/** A provider's method called with a bot's own token. */
export type ProviderCall = (args: {
  method: string;
  token: string;
  payload: object;
}) => Promise<Record<string, unknown>>;

/** What a provider reached over HTTP answers a request it does not take. */
export class ProviderRefusal extends Error {
  constructor(
    readonly answer: {
      status: number;
      headers?: Record<string, string>;
      body?: object;
    }
  ) {
    super(`the provider answers ${answer.status}`);
  }
}

/** Compares two secrets in a time that says nothing of where they differ. */
export const sameSecret = (a: string, b: string): boolean => {
  const [left, right] = [a, b].map((value) => {
    return crypto.createHash('sha256').update(value).digest();
  });
  return crypto.timingSafeEqual(left, right);
};

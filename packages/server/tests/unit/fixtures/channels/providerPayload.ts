import crypto from 'node:crypto';

import { listAt, recordAt, secondsAt, textAt } from 'src/lib/providerPayload';

export { listAt, recordAt, secondsAt, textAt };

/** A provider's method called with a bot's own token. */
export type ProviderCall = (args: {
  method: string;
  token: string;
  payload: object;
}) => Promise<Record<string, unknown>>;

/** Compares two secrets in a time that says nothing of where they differ. */
export const sameSecret = (a: string, b: string): boolean => {
  const [left, right] = [a, b].map((value) => {
    return crypto.createHash('sha256').update(value).digest();
  });
  return crypto.timingSafeEqual(left, right);
};

/** A request to a provider's own HTTP API, as a kind this deployment connects makes it. */
export type ApiRequest = {
  verb: string;
  /** Below the API's base URL, without the query. */
  path: string;
  query: Record<string, string>;
  token: string | null;
  /** Empty where the request sends none, or one that is not JSON. */
  body: Record<string, unknown>;
};

/** Given at once, or once a kind has worked it out. */
export type Eventually<T> = T | Promise<T>;

export type ApiAnswer = {
  status?: number;
  headers?: Record<string, string>;
  body: object | Buffer;
};

/** How the tests stand in for the API of a kind this deployment connects. */
export type ProviderApi = {
  /** The deployment's settings that connect the kind, its API at `url`. */
  env: (url: string) => Record<string, string>;
  /** What a request is recorded and refused as. */
  methodOf: (request: ApiRequest) => string;
  /** What a request is recorded with, where it is not its body. */
  payloadOf?: (request: ApiRequest) => Eventually<object>;
  answer: (request: ApiRequest) => Eventually<ApiAnswer>;
};

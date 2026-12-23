import { DomainError } from '../errors';
import { isCredentialHeaderName } from './toolSecretRedaction';

const MAX_RESPONSE_HEADERS = 32;

// RFC 9110 `token`, the grammar of a field name.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Response-only fields that carry an authentication challenge or its proof. */
const AUTHENTICATION_FIELD = /authenticat/i;

const isWithheld = (name: string): boolean => {
  return isCredentialHeaderName(name) || AUTHENTICATION_FIELD.test(name);
};

/**
 * `execute.response_headers` as the call reads it: lowercased, a credential
 * dropped even when a stored row declares one. Absent or empty means the call
 * answers its body alone.
 */
export const parseResponseHeaders = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name === 'string' && HEADER_NAME.test(name) && !isWithheld(name))
      names.add(name.toLowerCase());
  }
  return names.size > 0 ? [...names] : undefined;
};

export const validateResponseHeaders = (value: unknown): void => {
  if (value === undefined || value === null) return;
  const invalid = (detail: string) => {
    return new DomainError(
      'VALIDATION_FAILED',
      `execute.response_headers ${detail}`
    );
  };
  if (!Array.isArray(value)) throw invalid('must be an array of header names.');
  if (value.length > MAX_RESPONSE_HEADERS) {
    throw invalid(`holds at most ${MAX_RESPONSE_HEADERS} names.`);
  }
  for (const name of value) {
    if (typeof name !== 'string' || !HEADER_NAME.test(name)) {
      throw invalid(
        `entries are header names; ${JSON.stringify(name)} is not.`
      );
    }
    if (isWithheld(name)) {
      throw invalid(`may not name "${name}": it carries a credential.`);
    }
  }
};

/** The tool result: the body alone, or the body beside the declared headers. */
export const withResponseHeaders = (args: {
  body: unknown;
  response: Response;
  declared: string[] | undefined;
}): unknown => {
  if (!args.declared) return args.body;
  const headers: Record<string, string> = {};
  for (const name of args.declared) {
    const value = args.response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { body: args.body, headers };
};

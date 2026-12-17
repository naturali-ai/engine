import createDebug from 'debug';

import { DomainError } from '../errors';
import { naturaliEngineHeader } from './headerPrefix';
import { CALLER_CONTEXT_FAMILY, IAM_CONDITIONS } from './iamEngine';
import { isPlainObject } from './plainObject';
import { signToken, verifyToken } from './signedTokens';

/**
 * The context the operator asserts for a call made with a tenant's project
 * key, read by policies as `iam:CallerContext/<key>`. Only an unrestricted
 * credential mints the token carrying it, so a tenant holding the same key
 * cannot assert it.
 */

const log = createDebug('naturali-engine:caller-context');

const KEY_GRAMMAR = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_ENTRIES = 16;
const MAX_VALUE_LENGTH = 256;
export const CALLER_CONTEXT_DEFAULT_TTL_SECONDS = 300;
export const CALLER_CONTEXT_MAX_TTL_SECONDS = 3600;

export type CallerContext = Record<string, string>;

const callerContextKey = (key: string): string => {
  return `${IAM_CONDITIONS.namespace}:${CALLER_CONTEXT_FAMILY}/${key}`;
};

export const callerContextHeaderName = (): string => {
  return naturaliEngineHeader('Caller-Context');
};

const invalid = (message: string): DomainError => {
  return new DomainError('VALIDATION_FAILED', message);
};

/** A context body: 1 to 16 entries, keys in the grammar, non-empty string values. */
export const readCallerContext = (raw: unknown): CallerContext => {
  if (!isPlainObject(raw)) throw invalid('context must be an object');
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > MAX_ENTRIES) {
    throw invalid(`context holds 1 to ${MAX_ENTRIES} entries`);
  }
  const context: CallerContext = {};
  for (const [key, value] of entries) {
    if (!KEY_GRAMMAR.test(key)) {
      throw invalid(`context: '${key}' must match ${KEY_GRAMMAR.source}`);
    }
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_VALUE_LENGTH
    ) {
      throw invalid(
        `context: '${key}' must be a string of 1 to ${MAX_VALUE_LENGTH} characters`
      );
    }
    context[key] = value;
  }
  return context;
};

export const readCallerContextTtl = (raw: unknown): number => {
  if (raw === undefined) return CALLER_CONTEXT_DEFAULT_TTL_SECONDS;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > CALLER_CONTEXT_MAX_TTL_SECONDS
  ) {
    throw invalid(
      `expires_in must be an integer from 1 to ${CALLER_CONTEXT_MAX_TTL_SECONDS}`
    );
  }
  return raw;
};

/** The token the operator sends beside a project key of `projectPublicId`. */
export const createCallerContextToken = (args: {
  projectPublicId: string;
  context: CallerContext;
  expiresInSeconds: number;
}) => {
  const issuedAt = Math.floor(Date.now() / 1000);
  const token = signToken({
    typ: 'caller-context',
    claims: { prj: args.projectPublicId, ctx: args.context },
    expiresInSeconds: args.expiresInSeconds,
    issuedAtSeconds: issuedAt,
  });
  return {
    token,
    project_id: args.projectPublicId,
    context: args.context,
    expires_at: new Date(
      (issuedAt + args.expiresInSeconds) * 1000
    ).toISOString(),
  };
};

const refused = (reason: 'unverified' | 'project', message: string) => {
  return new DomainError(
    'CALLER_CONTEXT_INVALID',
    `${callerContextHeaderName()} ${message}`,
    { reason }
  );
};

const verifiedClaims = (token: string | string[]) => {
  if (typeof token !== 'string') return null;
  const claims = verifyToken({
    token: token.trim(),
    accept: ['caller-context'],
  });
  if (!claims || !isPlainObject(claims.ctx)) return null;
  return { prj: claims.prj, ctx: claims.ctx };
};

/**
 * The `iam:CallerContext/<key>` entries the request's header asserts, or `{}`
 * without the header. A header that does not verify, or that a credential of
 * another project sends, is refused rather than dropped, so a write never
 * passes as the key alone when the caller asserted otherwise.
 */
export const requestCallerContext = (args: {
  headers: Record<string, string | string[] | undefined>;
  keyProjectPublicId: string | undefined;
}): CallerContext => {
  // The prefix is read only when a header names the suffix, so a malformed
  // prefix fails the requests that send one rather than every request.
  const named = Object.keys(args.headers).some((name) => {
    return name.toLowerCase().endsWith('caller-context');
  });
  if (!named) return {};
  const token = args.headers[callerContextHeaderName().toLowerCase()];
  if (token === undefined) return {};
  const claims = verifiedClaims(token);
  if (!claims) {
    throw refused(
      'unverified',
      'must be an unexpired caller context token this deployment signed.'
    );
  }
  if (!args.keyProjectPublicId || claims.prj !== args.keyProjectPublicId) {
    throw refused(
      'project',
      "is accepted only from an API key scoped to the token's project, or an IAM token that key issued."
    );
  }
  const keys: CallerContext = {};
  for (const [key, value] of Object.entries(claims.ctx)) {
    if (typeof value === 'string') keys[callerContextKey(key)] = value;
  }
  log(
    'requestCallerContext: project=%s keys=%o',
    claims.prj,
    Object.keys(keys)
  );
  return keys;
};

/** `context` without any request-context key: only the header asserts one. */
export const withoutCallerContext = (
  context: Record<string, string> | undefined
): Record<string, string> => {
  return Object.fromEntries(
    Object.entries(context ?? {}).filter(([key]) => {
      return !IAM_CONDITIONS.isRequestContextKey(key);
    })
  );
};

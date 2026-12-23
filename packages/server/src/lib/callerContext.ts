import createDebug from 'debug';

import { DomainError } from '../errors';
import { naturaliEngineHeader } from './headerPrefix';
import { CALLER_CONTEXT_FAMILY, IAM_CONDITIONS } from './iamEngine';
import { signToken, verifyToken } from './signedTokens';
import { isStringRecord } from './stringBag';

/**
 * The context the operator asserts for a call made with a tenant's project
 * key, read by policies as `iam:CallerContext/<key>`. Only an unrestricted
 * credential mints the token carrying it, so a tenant holding the same key
 * cannot assert it.
 */

const log = createDebug('naturali-engine:caller-context');

const KEY_GRAMMAR = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_ENTRIES = 16;
export const CALLER_CONTEXT_DEFAULT_TTL_SECONDS = 300;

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

/**
 * A context body: 1 to 16 entries, keys in the grammar. The request schema
 * holds the values to strings of 1 to 256 characters.
 */
export const readCallerContext = (raw: CallerContext): CallerContext => {
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_ENTRIES) {
    throw invalid(`context holds 1 to ${MAX_ENTRIES} entries`);
  }
  for (const key of keys) {
    if (!KEY_GRAMMAR.test(key)) {
      throw invalid(`context: '${key}' must match ${KEY_GRAMMAR.source}`);
    }
  }
  return raw;
};

/** `expires_in` as sent; the request schema holds it to 1 to 3600. */
export const readCallerContextTtl = (raw: number | undefined): number => {
  return raw ?? CALLER_CONTEXT_DEFAULT_TTL_SECONDS;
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

const verifiedClaims = (token: string) => {
  const claims = verifyToken({
    token: token.trim(),
    accept: ['caller-context'],
  });
  if (!claims || !isStringRecord(claims.ctx)) return null;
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
  if (typeof token !== 'string') return {};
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
    keys[callerContextKey(key)] = value;
  }
  log(
    'requestCallerContext: project=%s keys=%o',
    claims.prj,
    Object.keys(keys)
  );
  return keys;
};

/**
 * A caller context work stores: absent is none, `undefined` when it does not
 * read, so work holding an entry outside `iam:CallerContext/` holds no
 * authority.
 */
export const readStoredCallerContext = (
  value: unknown
): CallerContext | undefined => {
  if (value === undefined) return {};
  if (!isStringRecord(value)) return undefined;
  const prefix = callerContextKey('');
  return Object.keys(value).every((key) => {
    return key.startsWith(prefix) && KEY_GRAMMAR.test(key.slice(prefix.length));
  })
    ? value
    : undefined;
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

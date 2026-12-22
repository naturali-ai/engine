import { DomainError } from '../errors';
import { isPlainObject } from './plainObject';

/**
 * Credential strategies for `http` tools. AWS and GCP are ordinary HTTPS+JSON
 * APIs — the only thing a static `headers` map cannot express is the
 * `Authorization` value itself: SigV4 is an HMAC computed per request over the
 * canonical request, and a GCP access token is minted from a signed JWT and
 * expires. Both are therefore modeled as an auth strategy on the existing
 * `http` transport rather than as new tool types, so `output_mapping`,
 * `body_mode`, guardrails, approvals, pipelines and error mapping keep working
 * unchanged.
 */
export type AwsSigV4AuthConfig = {
  type: 'aws_sigv4';
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

export type GcpServiceAccountAuthConfig = {
  type: 'gcp_service_account';
  credentials: string;
  scopes: string[];
};

/** The bearer of the connection the turn's actor holds through the client. */
export type OauthConnectionAuthConfig = {
  type: 'oauth_connection';
  oauthClientId: string;
};

/** A token the project's actor issuer signs for the turn's actor. */
export type ActorTokenAuthConfig = {
  type: 'actor_token';
  audience: string;
};

/** The token the direct call's caller sent, to an origin the call lists. */
export type CallerTokenAuthConfig = { type: 'caller_token' };

/** The deployment's signed assertion of which tool sent the request. */
export type ToolAssertionAuthConfig = { type: 'tool_assertion' };

export type HttpToolAuthConfig =
  | AwsSigV4AuthConfig
  | GcpServiceAccountAuthConfig
  | OauthConnectionAuthConfig
  | ActorTokenAuthConfig
  | CallerTokenAuthConfig
  | ToolAssertionAuthConfig;

export const asString = (value: unknown): string | undefined => {
  return typeof value === 'string' && value ? value : undefined;
};

const asStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => {
    return typeof entry === 'string' && !!entry;
  });
};

// ── Config parsing (wire snake_case → internal camelCase) ───────────────────

const parseAwsSigV4Config = (
  value: Record<string, unknown>
): AwsSigV4AuthConfig | undefined => {
  const region = asString(value.region);
  const service = asString(value.service);
  const accessKeyId = asString(value.access_key_id);
  const secretAccessKey = asString(value.secret_access_key);

  if (!region || !service || !accessKeyId || !secretAccessKey) {
    return undefined;
  }

  return {
    type: 'aws_sigv4',
    region,
    service,
    accessKeyId,
    secretAccessKey,
    sessionToken: asString(value.session_token),
  };
};

const parseGcpConfig = (
  value: Record<string, unknown>
): GcpServiceAccountAuthConfig | undefined => {
  const credentials = asString(value.credentials);
  const scopes = asStringArray(value.scopes);

  if (!credentials || scopes.length === 0) {
    return undefined;
  }

  return { type: 'gcp_service_account', credentials, scopes };
};

/**
 * Reads the stored/authored `execute.auth` bag into its internal shape. The
 * bag is wire-shaped (nothing rewrites request keys), so only snake_case names
 * are read — unlike `body_mode`, this field has no pre-single-casing rows to
 * stay compatible with.
 */
export const parseHttpToolAuthConfig = (
  value: unknown
): HttpToolAuthConfig | undefined => {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const type = asString(value.type);

  if (type === 'aws_sigv4') return parseAwsSigV4Config(value);
  if (type === 'gcp_service_account') return parseGcpConfig(value);
  if (type === 'oauth_connection') {
    const oauthClientId = asString(value.oauth_client_id);
    return oauthClientId ? { type, oauthClientId } : undefined;
  }
  if (type === 'actor_token') {
    const audience = asString(value.audience);
    return audience ? { type, audience } : undefined;
  }
  if (type === 'caller_token' || type === 'tool_assertion') return { type };

  return undefined;
};

// ── Write-time validation ──────────────────────────────────────────────────

/** Which config carries the `auth` bag: what every message names. */
export type AuthTarget = 'execute' | 'mcp';

type AuthValidatorArgs = {
  auth: Record<string, unknown>;
  target: AuthTarget;
  bodyMode?: 'json' | 'multipart';
  url?: unknown;
};

const requireField = (args: {
  value: unknown;
  field: string;
  target: AuthTarget;
}): void => {
  if (!asString(args.value)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.target}.auth.${args.field} is required and must be a non-empty string.`
    );
  }
};

/**
 * A signature over a hash of the exact payload, but in multipart mode `fetch`
 * generates the body and boundary itself, so the wire bytes are unknowable at
 * signing time and the receiver always rejects it.
 */
const refuseMultipart = (args: AuthValidatorArgs): void => {
  if (args.bodyMode === 'multipart') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `execute.auth type ${args.auth.type} does not support body_mode "multipart"; the request payload must be hashable at signing time.`
    );
  }
};

const validateAwsSigV4Auth = (args: AuthValidatorArgs): void => {
  const { target } = args;
  requireField({ value: args.auth.region, field: 'region', target });
  requireField({ value: args.auth.service, field: 'service', target });
  requireField({
    value: args.auth.access_key_id,
    field: 'access_key_id',
    target,
  });
  requireField({
    value: args.auth.secret_access_key,
    field: 'secret_access_key',
    target,
  });

  refuseMultipart(args);
};

const validateGcpAuth = (args: AuthValidatorArgs): void => {
  const { auth } = args;
  requireField({
    value: auth.credentials,
    field: 'credentials',
    target: args.target,
  });

  if (asStringArray(auth.scopes).length === 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'execute.auth.scopes is required and must be a non-empty array of strings.'
    );
  }
};

/** The URL's origin, or `null` for one that does not parse. */
export const originOf = (url: string): string | null => {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
};

/**
 * An actor token names one receiver: the origin the tool calls, so a token
 * minted for one API is never sent to another.
 */
const validateActorTokenAuth = (args: AuthValidatorArgs): void => {
  const { target } = args;
  requireField({ value: args.auth.audience, field: 'audience', target });
  const audience = args.auth.audience as string;
  const toolOrigin = typeof args.url === 'string' ? originOf(args.url) : null;
  if (originOf(audience) !== audience || audience !== toolOrigin) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${target}.auth.audience must be the origin of ${target}.url (${toolOrigin ?? 'a URL that does not parse'}); got '${audience}'.`
    );
  }
};

/** One validator per `auth.type`: the list of supported types. */
const AUTH_VALIDATORS: Record<
  HttpToolAuthConfig['type'],
  (args: AuthValidatorArgs) => void
> = {
  aws_sigv4: validateAwsSigV4Auth,
  gcp_service_account: validateGcpAuth,
  oauth_connection: (args) => {
    requireField({
      value: args.auth.oauth_client_id,
      field: 'oauth_client_id',
      target: args.target,
    });
  },
  actor_token: validateActorTokenAuth,
  caller_token: () => {},
  tool_assertion: refuseMultipart,
};

/**
 * The `auth` types each target takes. An `mcp` server is reached by its own
 * JSON-RPC requests, so only the strategies that name who the call is for apply.
 */
export const AUTH_TYPES_BY_TARGET: Record<
  AuthTarget,
  readonly HttpToolAuthConfig['type'][]
> = {
  execute: Object.keys(AUTH_VALIDATORS) as HttpToolAuthConfig['type'][],
  mcp: ['oauth_connection', 'actor_token'],
};

/**
 * Validates an authored `auth` bag at write time, so a malformed credential
 * config fails on `POST /tools` instead of at first call. Reads the wire
 * (snake_case) spelling, since it runs on the request body verbatim.
 */
export const validateHttpToolAuth = (args: {
  auth: unknown;
  target: AuthTarget;
  bodyMode?: 'json' | 'multipart';
  url?: unknown;
}): void => {
  const { target } = args;
  if (args.auth === undefined || args.auth === null) {
    return;
  }

  if (!isPlainObject(args.auth)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${target}.auth must be an object.`
    );
  }

  const type = asString(args.auth.type);
  const supported = AUTH_TYPES_BY_TARGET[target];
  const known = supported.find((entry) => {
    return entry === type;
  });

  if (!known) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `Unsupported ${target}.auth type '${type ?? ''}'. Supported types: ${supported.join(', ')}.`
    );
  }

  AUTH_VALIDATORS[known]({
    auth: args.auth,
    target,
    bodyMode: args.bodyMode,
    url: args.url,
  });
};

/**
 * Single source of truth for the `execute.auth` and `mcp.auth` business
 * rules, shared by the REST create/update paths and the tools formation module
 * (see `.claude/rules/modules.md` — a business rule lives in the lib, never
 * duplicated per transport).
 */
export const validateToolAuth = (args: {
  execute: unknown;
  mcp: unknown;
}): void => {
  if (isPlainObject(args.execute)) {
    // Mirrors `parseHttpExecuteConfig`'s precedence exactly: reading only the
    // wire spelling would let an authored `bodyMode: 'multipart'` pass
    // validation and then be honored, signing a payload hash that does not
    // match the body.
    const rawBodyMode = args.execute.bodyMode ?? args.execute.body_mode;
    validateHttpToolAuth({
      auth: args.execute.auth,
      target: 'execute',
      bodyMode: rawBodyMode === 'multipart' ? 'multipart' : 'json',
      url: args.execute.url,
    });
  }
  if (isPlainObject(args.mcp)) {
    validateHttpToolAuth({
      auth: args.mcp.auth,
      target: 'mcp',
      url: args.mcp.url,
    });
  }
};

/** An `mcp` tool's `auth`, parsed; `undefined` when it declares none. */
export const parseMcpToolAuthConfig = (
  mcp: unknown
): OauthConnectionAuthConfig | ActorTokenAuthConfig | undefined => {
  if (!isPlainObject(mcp)) return undefined;
  const parsed = parseHttpToolAuthConfig(mcp.auth);
  if (parsed?.type === 'oauth_connection' || parsed?.type === 'actor_token') {
    return parsed;
  }
  return undefined;
};

export const toolAuthFailed = (args: {
  message: string;
  meta?: Record<string, unknown>;
}): DomainError => {
  return new DomainError('TOOL_AUTH_FAILED', args.message, args.meta);
};

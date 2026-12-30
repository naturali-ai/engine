import { DomainError, isDeclaredDenialCode } from '../errors';
import type { NarrowedWrite } from '../errors/credentialNarrowedResolutions';
import type { RefuserType } from '../errors/forbiddenResolutions';
import type { ActingPrincipal } from './actingPrincipal';
import type { PolicyDenial } from './iam';
import { isPlainObject } from './plainObject';
import { principalFromAuthUser } from './principals';

/** Each has its `FORBIDDEN` hint, so a refusal points at what refused. */
type DeniedPrincipalType = RefuserType;

/** The caller's own principal an IAM token was minted for, opaque to the server. */
export type MintedPrincipal = { type: string; id: string };

/**
 * Whose policies refused: the request's credential (`user`, `api_key`, or
 * `caller` where the site holds its policies but not its id), what narrows it
 * (an `iam_token` bound, an `on_behalf_of` assertion's cap, a `generation`'s
 * execution identity, a `project`'s `agent_policy_ids`, an `organization`'s attached
 * policies, an `actor_group`'s), an `actor` holding its actor token's `policy_ids`, or a
 * resource acting under its own `policy_ids` (`agent`, `trigger`, or a
 * `RESOURCE_GRANT_PRINCIPALS` type). `id` is `null` where the refusing site holds the policy
 * but not its owner's id. An `iam_token` minted for a `principal` carries it; an
 * `actor_group` whose actor is not a member names that actor as `non_member`.
 */
export type DeniedPrincipal =
  | {
      type: Exclude<DeniedPrincipalType, 'iam_token' | 'actor_group'>;
      id: string | null;
    }
  | { type: 'iam_token'; id: string | null; principal?: MintedPrincipal }
  | { type: 'actor_group'; id: string | null; non_member?: string };

/**
 * Whose set refused a check, and the `denial` of the `Deny` statement that
 * decided it (`null` when none declares one, or nothing but a missing `Allow`
 * refused).
 */
export type Refusal = {
  principal: DeniedPrincipal;
  denial: PolicyDenial | null;
};

/**
 * The refusal of the last denied check of `action` (on `resource`): the set
 * the authorizer recorded, else the credential's own with no denial.
 */
export type RefusedBy = (args: {
  action: string;
  resource: string | null;
}) => Refusal;

export type DeniedAction = { action: string; resource: string | null };

const PRINCIPAL_LABELS: Record<DeniedPrincipal['type'], string> = {
  user: 'user',
  api_key: 'API key',
  caller: 'caller',
  iam_token: 'IAM token',
  on_behalf_of: 'On-Behalf-Of assertion',
  generation: 'generation',
  project: 'project',
  organization: 'organization',
  actor: 'actor',
  actor_group: 'actor group',
  subscription: 'subscription',
  agent: 'agent',
  trigger: 'trigger',
  eval: 'eval',
  decider: 'decider',
  ingestion_rule: 'ingestion rule',
  memory_rule: 'memory rule',
  playbook_version: 'playbook version',
  channel: 'channel',
};

const LABELS: Readonly<Record<string, string>> = PRINCIPAL_LABELS;

type NamedPrincipal = { type: string; id: string | null; non_member?: string };

/**
 * Whom a refusal names: a token minted for a principal names that principal,
 * since its jti never reaches the minter's caller.
 */
const namedBy = (principal: DeniedPrincipal): NamedPrincipal => {
  if (principal.type === 'iam_token' && principal.principal) {
    return principal.principal;
  }
  if (principal.type === 'actor_group' && principal.non_member) {
    return { ...principal };
  }
  return { type: principal.type, id: principal.id };
};

const owner = (named: { type: string; id: string | null }): string => {
  const label = Object.hasOwn(LABELS, named.type)
    ? LABELS[named.type]
    : named.type;
  return named.id === null ? `the ${label}'s` : `${label} ${named.id}'s`;
};

const describeAction = (denied: DeniedAction): string => {
  return denied.resource === null
    ? denied.action
    : `${denied.action} on ${denied.resource}`;
};

export const authorizationDenialMessage = (args: {
  principal: DeniedPrincipal;
  denied: DeniedAction[];
}): string => {
  const named = namedBy(args.principal);
  const actions = args.denied.map(describeAction).join(', ');
  if (named.non_member !== undefined) {
    return `Forbidden: actor ${named.non_member} is not a member of actor group ${named.id}, so the group denies ${actions}`;
  }
  return `Forbidden: ${owner(named)} policies deny ${actions}`;
};

/**
 * Every `FORBIDDEN` the server raises. `meta` names the first denied action
 * and resource and who denied it; `extra` adds a site's own fields beside them.
 * A policy's `denial` answers its own code and message and adds its `meta`.
 */
export const authorizationDenied = (args: {
  principal: DeniedPrincipal;
  denial: PolicyDenial | null;
  denied: [DeniedAction, ...DeniedAction[]];
  extra?: Record<string, unknown>;
}): DomainError => {
  const [first] = args.denied;
  const { denial } = args;
  return new DomainError(
    'FORBIDDEN',
    denial?.message ??
      authorizationDenialMessage({
        principal: args.principal,
        denied: args.denied,
      }),
    {
      ...denial?.meta,
      ...args.extra,
      action: first.action,
      resource: first.resource,
      denied_by: namedBy(args.principal),
    },
    denial ? { relayed: { code: denial.code, httpStatus: 403 } } : undefined
  );
};

/**
 * A writer, or a resource's grant, missing an action the resource would
 * perform: the refusing `Deny`'s denial when it declares one, else
 * `ACTION_NOT_HELD` worded by `message`.
 */
export const actionNotHeld = (args: {
  refusedBy: RefusedBy;
  action: string;
  resource: string;
  message: string;
  /** What else the refusal names, such as the tool performing the action. */
  meta?: Record<string, string>;
}): DomainError => {
  const denied = { action: args.action, resource: args.resource };
  const refusal = args.refusedBy(denied);
  if (refusal.denial) {
    return authorizationDenied({
      ...refusal,
      denied: [denied],
      extra: args.meta,
    });
  }
  return new DomainError('ACTION_NOT_HELD', args.message, {
    ...args.meta,
    ...denied,
  });
};

/** The request's credential, as the principal whose policies refused it. */
export const callerPrincipal = (authUser: {
  terms: { principal: ActingPrincipal };
}): DeniedPrincipal => {
  const { principalType, principalId } = principalFromAuthUser(authUser);
  return { type: principalType, id: principalId };
};

type RefusableAuthUser = { isAllowed: { refusedBy: RefusedBy } };

/** The refusal of the request's check of `action` on `resource`. */
export const requestRefusal = (args: {
  authUser: RefusableAuthUser;
  action: string;
  resource: string | null;
}): Refusal => {
  return args.authUser.isAllowed.refusedBy({
    action: args.action,
    resource: args.resource,
  });
};

/** A refusal of the request's authority, naming the set that refused. */
export const callerDenied = (args: {
  authUser: RefusableAuthUser;
  action: string;
  resource: string | null;
  extra?: Record<string, unknown>;
}): DomainError => {
  return authorizationDenied({
    ...requestRefusal(args),
    denied: [{ action: args.action, resource: args.resource }],
    extra: args.extra,
  });
};

/** A refusal by an agent's `policy_ids`, on every tool path that checks them. */
export const agentDenied = (args: {
  agentId: string | null;
  action: string;
  resource: string | null;
}): DomainError => {
  return authorizationDenied({
    principal: { type: 'agent', id: args.agentId },
    denial: null,
    denied: [{ action: args.action, resource: args.resource }],
  });
};

/** The code a refusal answers, for a listing that reports one without raising it. */
export const AUTHORIZATION_DENIAL_CODE = 'FORBIDDEN';

/** A declared denial code relays as a `FORBIDDEN`; `null` for any other. */
export const denialCodeOf = (code: string): 'FORBIDDEN' | null => {
  return isDeclaredDenialCode(code) ? 'FORBIDDEN' : null;
};

export const isAuthorizationDenial = (error: unknown): error is DomainError => {
  return error instanceof DomainError && error.code === 'FORBIDDEN';
};

const isDeniedPrincipalType = (type: unknown): type is DeniedPrincipalType => {
  return typeof type === 'string' && Object.hasOwn(PRINCIPAL_LABELS, type);
};

const readMintedPrincipal = (value: unknown): MintedPrincipal | null => {
  return isPlainObject(value) &&
    typeof value.type === 'string' &&
    typeof value.id === 'string'
    ? { type: value.type, id: value.id }
    : null;
};

/**
 * A stored or sealed refusing principal; null for one that does not read.
 * `non_member` is never stored: a non-member's group allows nothing to seal.
 */
export const readDeniedPrincipal = (value: unknown): DeniedPrincipal | null => {
  if (!isPlainObject(value) || !isDeniedPrincipalType(value.type)) return null;
  const { type, id } = value;
  if (id !== null && typeof id !== 'string') return null;
  if (value.principal === undefined) return { type, id };
  const principal = readMintedPrincipal(value.principal);
  return type === 'iam_token' && principal ? { type, id, principal } : null;
};

export const isDeniedPrincipal = (value: unknown): value is DeniedPrincipal => {
  return readDeniedPrincipal(value) !== null;
};

/**
 * A refusal of an operation no policy opens: it takes an admin's credential.
 * `call` says what makes this call of `action` one, when others are not.
 */
export const adminCredentialRequired = (args: {
  action: string;
  call?: string;
  /** Whether an admin's credential pinned or capped is refused too. */
  unrestricted: boolean;
}): DomainError => {
  const { action, call } = args;
  const operation = call === undefined ? action : `${action} ${call}`;
  const taken = args.unrestricted ? 'an unrestricted' : 'an';
  return new DomainError(
    'ADMIN_CREDENTIAL_REQUIRED',
    `${operation} takes ${taken} admin's credential, which this one is not.`,
    { action }
  );
};

const NARROWED_WRITE_MESSAGES: Record<NarrowedWrite, string> = {
  api_key:
    "This request is narrowed beyond its credential's own grant and cannot write an API key.",
  oauth_consent:
    "This request is narrowed beyond its credential's own grant and cannot write an OAuth consent.",
  actor_token:
    'A request serving an actor creates no actor token: the token would outlive the access the request was given.',
};

/**
 * A request narrowed beyond its credential's own grant writes no durable
 * credential: the credential would outlive the narrowing it was made under.
 * `meta.writing` picks the hint (`errors/credentialNarrowedResolutions.ts`).
 */
export const credentialNarrowed = (args: {
  writing: NarrowedWrite;
}): DomainError => {
  return new DomainError(
    'CREDENTIAL_NARROWED',
    NARROWED_WRITE_MESSAGES[args.writing],
    { writing: args.writing }
  );
};

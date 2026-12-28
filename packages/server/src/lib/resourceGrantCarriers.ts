import type { RefuserType } from '../errors/forbiddenResolutions';
import type { GrantCarrier } from './policyCarrierRoles';

/**
 * Every resource whose work runs under its own grant, by its
 * `WRITER_RULE_CARRIERS` name, with the principal type a record or a refusal
 * names it by. `lib/resourceGrants.ts` reads each one's grant.
 */
export const RESOURCE_GRANT_PRINCIPALS = {
  triggers: 'trigger',
  evals: 'eval',
  deciders: 'decider',
  ingestionRules: 'ingestion_rule',
  memoryRules: 'memory_rule',
  playbookVersions: 'playbook_version',
  channels: 'channel',
} as const satisfies Record<string, RefuserType>;

/** A resource that starts work on its own and acts as itself. */
export type ActingResourceCarrier = keyof typeof RESOURCE_GRANT_PRINCIPALS;

export type ResourceGrantPrincipalType =
  (typeof RESOURCE_GRANT_PRINCIPALS)[ActingResourceCarrier];

export const RESOURCE_GRANT_PRINCIPAL_TYPES: readonly ResourceGrantPrincipalType[] =
  Object.values(RESOURCE_GRANT_PRINCIPALS);

/**
 * How a carrier's grant is read at each check. `actor`: `bound`
 * replaces `${iam:ActorId}` with the actor the grant names, `unbound` leaves
 * it unbound (`evaluateCondition`). `owner`: each policy acts within its
 * stored owner's reach, or within the project the work is pinned to.
 * `carrier`: its declaration in `POLICY_CARRIER_ROLES`, or `derived` where the
 * grant is what the resource's own configuration names, with no `policy_ids`. `named`: the id a
 * refusal names `principal` by, the resource's own or its bound actor's.
 */
type GrantReading = {
  carrier: GrantCarrier | 'derived';
  principal: ResourceGrantPrincipalType | 'agent' | 'actor';
  actor: 'bound' | 'unbound';
  owner: 'stored' | 'pinned';
  named: 'resource' | 'actor';
};

const acting = (
  carrier: ActingResourceCarrier & GrantCarrier
): GrantReading & { carrier: GrantCarrier } => {
  return {
    carrier,
    principal: RESOURCE_GRANT_PRINCIPALS[carrier],
    actor: 'unbound',
    owner: 'stored',
    named: 'resource',
  };
};

/**
 * Every resource a grant can name: each acting resource; a `run_as: agent`
 * agent, whose grant holds a turn a caller started and acts for the turn's
 * actor in the project the turn runs in; and an actor token, named by its id,
 * whose `policy_ids` its actor's requests hold, bound to that actor.
 */
export const RESOURCE_GRANT_READINGS = {
  triggers: acting('triggers'),
  evals: acting('evals'),
  deciders: acting('deciders'),
  ingestionRules: acting('ingestionRules'),
  memoryRules: acting('memoryRules'),
  playbookVersions: acting('playbookVersions'),
  // It may start the agents its channel names and nothing else.
  channels: {
    carrier: 'derived',
    principal: 'channel',
    actor: 'unbound',
    owner: 'pinned',
    named: 'resource',
  },
  agents: {
    carrier: 'agentRunAsAgent',
    principal: 'agent',
    actor: 'bound',
    owner: 'pinned',
    named: 'resource',
  },
  actors: {
    carrier: 'actorToken',
    principal: 'actor',
    actor: 'bound',
    owner: 'pinned',
    named: 'actor',
  },
} as const satisfies Record<
  ActingResourceCarrier | 'agents' | 'actors',
  GrantReading
>;

export type ResourceGrantCarrier = keyof typeof RESOURCE_GRANT_READINGS;

export const isResourceGrantCarrier = (
  value: unknown
): value is ResourceGrantCarrier => {
  return (
    typeof value === 'string' && Object.hasOwn(RESOURCE_GRANT_READINGS, value)
  );
};

/** The carriers whose grant derives from their configuration. */
export type DerivedGrantCarrier = {
  [
    K in ResourceGrantCarrier
  ]: (typeof RESOURCE_GRANT_READINGS)[K]['carrier'] extends 'derived'
    ? K
    : never;
}[ResourceGrantCarrier];

export type PolicyIdsGrantCarrier = Exclude<
  ResourceGrantCarrier,
  DerivedGrantCarrier
>;

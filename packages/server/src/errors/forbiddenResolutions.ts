/**
 * Every principal type a refusal names in `meta.denied_by.type`
 * (`lib/authorizationDenial.ts`), each with its hint below.
 */
export type RefuserType =
  | 'user'
  | 'api_key'
  | 'caller'
  | 'iam_token'
  | 'on_behalf_of'
  | 'generation'
  | 'project'
  | 'organization'
  | 'actor'
  | 'actor_group'
  | 'subscription'
  | 'agent'
  | 'trigger'
  | 'eval'
  | 'decider'
  | 'ingestion_rule'
  | 'memory_rule'
  | 'playbook_version'
  | 'channel';

const resourceGrant = (label: string): string => {
  return `The ${label}'s \`policy_ids\`, which its work runs under, do not grant this action. Give the ${label} a policy granting it.`;
};

/**
 * A `FORBIDDEN`'s hint by the set `meta.denied_by` names, so it points at what
 * refused. No route tokens: the hints export carries the per-code hint only.
 */
export const FORBIDDEN_RESOLUTIONS: Record<RefuserType, string> = {
  user: "The user's policies do not grant this action. Attach a policy granting it to the user, or use a credential that has it.",
  api_key:
    "The API key's policies do not grant this action. Give the key a policy granting it, or use a key that has it.",
  caller:
    'The credential authenticated but is not allowed this action. Attach an IAM policy granting the action to the caller, or use a credential that has it.',
  iam_token:
    "The IAM token's policy does not grant this action. Issue a token whose `policy` or `policy_ids` grant it.",
  on_behalf_of:
    'The `On-Behalf-Of` assertion narrows this request to an authority that does not grant this action. Assert a principal that holds it, or call without the assertion.',
  generation:
    "The generation's execution identity does not grant this action: the agent's `policy_ids` with `run_as: agent`, else its caller's. Grant it there.",
  project:
    "A cap of the project does not grant this action: `agent_policy_ids` over its agents' work, `actor_policy_ids` over its actor tokens. Widen the cap, or act outside it.",
  organization:
    "The policies attached to the project's organization do not grant this action. Have an admin of the organization attach one granting it.",
  actor:
    "The actor token's `policy_ids` do not grant this action. Issue an actor token whose `policy_ids` grant it.",
  actor_group:
    "The actor group's `policy_ids` (`meta.denied_by.id`) do not grant this action: they cap every call its members make in the group. Add a policy granting it to the group's `policy_ids`, or call without the group.",
  subscription:
    "The plan of the subscription (`meta.denied_by.id`) does not grant this action in the subscription's current state. Subscribe to a plan whose `policy_ids` grant it, or settle the subscription.",
  agent: resourceGrant('agent'),
  trigger: resourceGrant('trigger'),
  eval: resourceGrant('eval'),
  decider: resourceGrant('decider'),
  ingestion_rule: resourceGrant('ingestion rule'),
  memory_rule: resourceGrant('memory rule'),
  playbook_version: resourceGrant('playbook version'),
  channel:
    'A channel starts only the agents it names. Name the agent on the channel, or start the work with a credential that holds it.',
};

const BY_TYPE: Readonly<Record<string, string>> = FORBIDDEN_RESOLUTIONS;

/** The hint of a refusal by an actor group whose actor is not a member. */
export const ACTOR_GROUP_NON_MEMBER_RESOLUTION =
  'The actor (`meta.denied_by.non_member`) is not a member of the actor group the call acts in (`meta.denied_by.id`), so the group allows nothing. Add the actor to the group, or call without the group: an actor token naming none, or a session in none.';

/** The hint for the set `meta.denied_by` names; undefined when it names none. */
export const forbiddenResolution = (
  meta: Record<string, unknown> | undefined
): string | undefined => {
  const deniedBy: unknown = meta?.denied_by;
  if (typeof deniedBy !== 'object' || deniedBy === null) return;
  const type = 'type' in deniedBy ? deniedBy.type : undefined;
  if (typeof type !== 'string') return;
  if (type === 'actor_group' && 'non_member' in deniedBy) {
    return ACTOR_GROUP_NON_MEMBER_RESOLUTION;
  }
  return Object.hasOwn(BY_TYPE, type) ? BY_TYPE[type] : undefined;
};

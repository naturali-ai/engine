import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { Bound } from '../middleware/authority';
import { boundAllows, NOTHING } from '../middleware/authority';
import { capBound, ownPoliciesGrant } from '../middleware/authScopedBoundary';
import {
  actorGroupCap,
  type ActorGroupContext,
  actorGroupOf,
} from './actorGroupCaps';
import { currentActorId } from './actorResolution';
import { narrowAuthority } from './authorityNarrowing';
import type { DeniedPrincipal } from './authorizationDenial';
import type { SrnLink } from './srnEvaluation';
import { type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:actorGroupContext');

/**
 * The one reader of what an actor is in a group, for every check a call makes
 * in the group's context (`tests/harness/actorGroupChokepoint.test.mjs`).
 */

export const ACTOR_GROUP_ROLES = ['admin', 'member'] as const;

type Membership = {
  groupRole: string;
  policyIds: string[];
  memberPolicyIds: string[];
};

/**
 * The actor's membership, read live; null when it is not a member, or when
 * the group or the actor is gone.
 */
export const findActorGroupMembership = async (
  context: ActorGroupContext
): Promise<Membership | null> => {
  const member = await db.ActorGroupMember.findOne({
    where: { actorPublicId: await currentActorId(context.actor) },
    attributes: ['role'],
    include: [
      {
        model: db.ActorGroup,
        as: 'actorGroup',
        where: { publicId: context.group },
        attributes: ['policyIds', 'memberPolicyIds'],
        required: true,
      },
    ],
  });
  return member
    ? {
        groupRole: member.role,
        policyIds: member.actorGroup.policyIds,
        memberPolicyIds: member.actorGroup.memberPolicyIds,
      }
    : null;
};

/**
 * What a call in the group's context is held to, and whom its refusal names:
 * nothing once not a member, refused as the group naming the actor.
 */
export const actorGroupBound = async (
  context: ActorGroupContext
): Promise<{ principal: DeniedPrincipal; bound: Bound }> => {
  const membership = await findActorGroupMembership(context);
  if (!membership) {
    return {
      principal: {
        type: 'actor_group',
        id: context.group,
        non_member: context.actor,
      },
      bound: NOTHING,
    };
  }
  return {
    principal: { type: 'actor_group', id: context.group },
    bound: capBound({
      carrier: 'actorGroup',
      policyIds: membership.policyIds,
      actorId: context.actor,
    }),
  };
};

/** A check of a deployment's own action on the group `context.group`. */
export type GroupActionCheck = {
  projectPublicId: string;
  action: string;
  resource: string;
  tagBags: Record<string, string>[];
  context: Record<string, string>;
};

/**
 * Whether the actor's role in the group a deployment's action names allows it:
 * an admin's always, a member's when the group's `member_policy_ids` do,
 * whatever group the call acts in.
 */
export const actorGroupRoleAllows = async (args: {
  context: ActorGroupContext;
  check: GroupActionCheck;
  getSrnLinks: (name: string) => Promise<SrnLink[]>;
}): Promise<boolean> => {
  const { context, check } = args;
  const membership = await findActorGroupMembership(context);
  if (!membership) return false;
  if (membership.groupRole === 'admin') return true;
  const { principal, bound } = ownPoliciesGrant({
    carrier: 'actorGroupMember',
    principal: { type: 'actor_group', id: context.group },
    policyIds: async () => {
      return membership.memberPolicyIds;
    },
    actorId: context.actor,
    owner: 'stored',
  });
  return boundAllows({
    principal,
    bound,
    check,
    getSrnLinks: args.getSrnLinks,
  });
};

/** One refusal whether the group exists or not, so it tells neither. */
export const assertActorGroupMember = async (args: {
  group: string;
  actor: string | null;
}): Promise<void> => {
  const { group, actor } = args;
  if (actor && (await findActorGroupMembership({ group, actor }))) return;
  log('assertActorGroupMember: actor=%s group=%s refused', actor, group);
  throw new DomainError(
    'ACTOR_GROUP_MEMBERSHIP_REQUIRED',
    actor
      ? `Actor '${actor}' is not a member of actor group '${group}'.`
      : `A call in actor group '${group}' needs an actor who is a member of it.`,
    { actor_group_id: group, actor_id: actor }
  );
};

/** The group a call acts in: its credential's, else the one it names. */
export const actingGroup = (args: {
  credential: string | null;
  named: string | null | undefined;
}): string | null => {
  const { credential, named } = args;
  if (credential && named && credential !== named) {
    throw new DomainError(
      'ACTOR_GROUP_MISMATCH',
      `This request acts in actor group ${credential}, so it cannot act in ${named}.`,
      { actor_group_id: credential }
    );
  }
  return credential ?? named ?? null;
};

/**
 * The group a session opens in: the one its opener's credential acts in, which
 * a session of no actor's cannot, else the one the create names.
 */
export const openingGroup = (args: {
  actorId?: string | null;
  actorGroupId?: string | null;
  credentialGroup: string | null;
}): string | null => {
  return actingGroup({
    credential: args.actorId ? args.credentialGroup : null,
    named: args.actorGroupId,
  });
};

/**
 * The authority of a session's work for `actor`, held to the group the call
 * acts in: refused unless the actor is a member. An authority in no group on
 * a session in none stays as it is.
 */
export const withActorGroup = async (args: {
  authority: WorkAuthority | null;
  sessionGroup: string | null;
  actor: string | null;
}): Promise<WorkAuthority | null> => {
  const { authority, sessionGroup, actor } = args;
  const group = actingGroup({
    credential: actorGroupOf(authority?.caps)?.group ?? null,
    named: sessionGroup,
  });
  if (!group) return authority;
  // Work of no actor's own, started in a group, stays under its starter's cap.
  if (!sessionGroup && !actor) return authority;
  await assertActorGroupMember({ group, actor });
  if (!authority || !actor) return authority;
  return narrowAuthority({
    authority,
    by: { grant: authority.grant, caps: [actorGroupCap({ group, actor })] },
  });
};

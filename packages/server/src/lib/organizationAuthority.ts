import { db } from '../db';
import { resolveCarriedPolicies } from './attachedPolicies';
import type { OwnedPolicy } from './iam';
import { listOrganizationActionPatterns } from './iamRegistrations';
import { projectOfName } from './policyProjectIds';
import {
  findOrganizationRow,
  findRequestProject,
  type OrganizationRow,
} from './requestRows';
import { buildSrn } from './srn';
import type { SrnLink } from './srnEvaluation';

/** Where a check lands: a project, or an organization's own resources. */
export type CheckScope = { project: string } | { organization: string };

/** The organization a check's scope falls in, or null when it is in none. */
const organizationOfScope = async (
  scope: CheckScope
): Promise<OrganizationRow | null> => {
  if ('organization' in scope) return findOrganizationRow(scope.organization);
  const project = await findRequestProject(scope.project);
  return project?.organization ?? null;
};

const groupRoot = (organizationPublicId: string): string => {
  return buildSrn({
    steps: [{ type: 'organization', id: organizationPublicId }],
  });
};

/** The live ancestor links of a name: the current group of the project it sits in. */
export const loadSrnLinks = async (name: string): Promise<SrnLink[]> => {
  const projectId = projectOfName(name);
  if (projectId === undefined) return [];
  const group = await organizationOfScope({ project: projectId });
  return group ? [{ ancestor: groupRoot(group.publicId) }] : [];
};

/**
 * The organization's attached policies, control and the owner's, as one cap
 * every check in the organization must satisfy; `null` when the scope is in no
 * organization or the cap narrows nothing.
 */
export const loadOrganizationCap = async (args: {
  scope: CheckScope;
}): Promise<{ organization: string; policies: OwnedPolicy[] } | null> => {
  const group = await organizationOfScope(args.scope);
  if (!group) return null;
  const policies = await resolveCarriedPolicies({
    carrier: 'organization',
    policyIds: [group.controlPolicyIds, group.policyIds].flatMap((ids) => {
      return Array.isArray(ids) ? ids : [];
    }),
    actorId: null,
  });
  return policies ? { organization: group.publicId, policies } : null;
};

/** Every organization action, within each organization named. */
export const ownedOrganizationsGrant = (args: {
  organizationPublicIds: readonly string[];
}): OwnedPolicy[] => {
  return args.organizationPublicIds.map((id) => {
    return {
      owner: { type: 'organization', id },
      document: {
        statement: [
          { effect: 'Allow', action: listOrganizationActionPatterns() },
        ],
      },
    };
  });
};

/**
 * What the owner of an organization holds on it: every organization action, built-in or
 * registered, within the organization. Empty for a user owning none.
 */
export const loadOwnedOrganizationsGrant = async (args: {
  userPublicId: string;
}): Promise<OwnedPolicy[]> => {
  const groups = await db.Organization.findAll({
    attributes: ['publicId'],
    include: [
      {
        model: db.User,
        as: 'owner',
        attributes: [],
        where: { publicId: args.userPublicId },
      },
    ],
  });
  return ownedOrganizationsGrant({
    organizationPublicIds: groups.map((group) => {
      return group.publicId as string;
    }),
  });
};

/**
 * Where an organization key acts: its organization's reach, which follows a
 * project joining or leaving it. An organization no longer stored allows nothing.
 */
export const loadOrganizationConfinement = async (args: {
  organizationId: number;
}): Promise<OwnedPolicy> => {
  const group = await db.Organization.findByPk(args.organizationId, {
    attributes: ['publicId'],
  });
  if (!group) {
    return {
      owner: 'top',
      document: { statement: [{ effect: 'Deny', action: ['*'] }] },
    };
  }
  return {
    owner: { type: 'organization', id: group.publicId as string },
    document: { statement: [{ effect: 'Allow', action: ['*'] }] },
  };
};

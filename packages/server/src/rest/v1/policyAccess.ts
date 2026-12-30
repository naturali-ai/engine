/** How a policy route authorizes: project, organization or global policy. */
import type { Context } from 'src/Context';
import { type DomainError, notFound } from 'src/errors';
import { callerDenied } from 'src/lib/authorizationDenial';
import { listOwnedOrganizationPublicIds } from 'src/lib/organizations';
import { readsShowing } from 'src/lib/permissionCatalog';
import { findPolicyScope } from 'src/lib/policies';
import { organizationSrn, topLevelSrn } from 'src/lib/srnNames';
import { admitAuthorized } from 'src/middleware/admission';
import { recordAuthorizationDecision } from 'src/middleware/audit';

import {
  type AuthenticatedContext,
  requireAdmin,
  requireAuth,
  resolveReadProjectIds,
} from './helpers';
import { authorizeOrganization } from './organizationAccess';
import { authorizeResource } from './resourceAccess';
import { resourcePins } from './resourcePins';

/** The organization action each policy action is on an organization policy. */
const ORGANIZATION_POLICY_ACTIONS: Readonly<Record<string, string>> = {
  'policies:ListPolicies': 'organizations:ListPolicies',
  'policies:CreatePolicy': 'organizations:CreatePolicy',
  'policies:GetPolicy': 'organizations:GetPolicy',
  'policies:UpdatePolicy': 'organizations:UpdatePolicy',
  'policies:DeletePolicy': 'organizations:DeletePolicy',
};

/**
 * The organization a policy request names, once the caller may take the
 * organization action `action` maps to on its policies (`policyId` one of
 * them).
 */
export const authorizeOrganizationPolicy = (args: {
  ctx: AuthenticatedContext;
  organizationPublicId: string;
  action: string;
  policyId?: string;
  systemTags?: Record<string, string>;
}): ReturnType<typeof authorizeOrganization> => {
  return authorizeOrganization({
    ctx: args.ctx,
    organizationPublicId: args.organizationPublicId,
    action: ORGANIZATION_POLICY_ACTIONS[args.action],
    organizationType: 'policy',
    resourceId: args.policyId,
    systemTags: args.systemTags,
  });
};

/**
 * The policy actions a caller other than the unrestricted admin takes on a
 * global policy, each resolving the projects where the caller holds it.
 */
const GLOBAL_POLICY_READS: Readonly<
  Record<string, (ctx: AuthenticatedContext) => Promise<number[] | undefined>>
> = {
  'policies:ListPolicies': (ctx) => {
    return resolveReadProjectIds({
      ctx,
      action: 'policies:ListPolicies',
      resourceType: 'policy',
    });
  },
  'policies:GetPolicy': (ctx) => {
    return resolveReadProjectIds({
      ctx,
      action: 'policies:GetPolicy',
      resourceType: 'policy',
    });
  },
};

/**
 * The organizations whose policies the caller may reach: an organization
 * key's own, else those its user owns.
 */
const callerOrganizations = (ctx: AuthenticatedContext): Promise<string[]> => {
  const { authUser } = ctx;
  if (authUser.apiKeyOrganizationPublicId !== undefined) {
    return Promise.resolve([authUser.apiKeyOrganizationPublicId]);
  }
  return listOwnedOrganizationPublicIds({ ownerUserId: authUser.id ?? -1 });
};

/**
 * Whether the caller takes `action`, as its organization action, on the
 * policies of some organization it reaches.
 */
const holdsInOrganization = async (args: {
  ctx: AuthenticatedContext;
  action: string;
}): Promise<boolean> => {
  for (const organizationPublicId of await callerOrganizations(args.ctx)) {
    const allowed = await args.ctx.authUser.isAllowedOnOrganization({
      organizationPublicId,
      action: ORGANIZATION_POLICY_ACTIONS[args.action],
      resource: organizationSrn({
        organizationId: organizationPublicId,
        type: 'policy',
      }),
    });
    if (allowed) return true;
  }
  return false;
};

/** The global policy acted on, or their collection. */
const globalPolicySrn = (policy?: { id: string }): string | null => {
  return topLevelSrn({ type: 'policy', id: policy?.id });
};

const policyPins = resourcePins({ listOperation: 'listPolicies' });

export const policyNotFound = (policyId: string): DomainError => {
  return notFound({ noun: 'Policy', id: policyId });
};

/**
 * Authorizes `action` on the global policies: every write for the
 * unrestricted admin only, a read for any caller holding it in a project or in
 * an organization, or in the one `organizationPublicId` names when given. An
 * unpublished one (`policy`, the one acted on) is private, `404` to all but
 * the unrestricted admin. Answers whether the caller sees only the published
 * ones.
 */
export const authorizeGlobalPolicies = async (args: {
  ctx: AuthenticatedContext;
  action: string;
  policy?: { id: string; published: boolean };
  organizationPublicId?: string;
}): Promise<{ publishedOnly: boolean }> => {
  const { ctx, action, organizationPublicId } = args;
  const { unrestricted } = ctx.authUser;
  if (!unrestricted && args.policy?.published === false) {
    throw policyNotFound(args.policy.id);
  }
  if (organizationPublicId !== undefined) {
    await authorizeOrganizationPolicy({ ctx, organizationPublicId, action });
    return { publishedOnly: !unrestricted };
  }
  const projectsHolding = GLOBAL_POLICY_READS[action];
  if (unrestricted || projectsHolding === undefined) {
    await requireAdmin(
      ctx,
      action,
      globalPolicySrn(args.policy),
      'on a global policy'
    );
    return { publishedOnly: false };
  }
  const projectIds = await projectsHolding(ctx);
  const allowed =
    (projectIds !== undefined && projectIds.length > 0) ||
    (await holdsInOrganization({ ctx, action }));
  recordAuthorizationDecision(ctx, { action, allowed });
  if (!allowed) {
    throw callerDenied({ authUser: ctx.authUser, action, resource: null });
  }
  await admitAuthorized(ctx, action);
  return { publishedOnly: true };
};

/**
 * An organization policy authorizes as an organization action, a project
 * policy against its own SRN, a global one as the global policies do; every
 * policy for the unrestricted admin stays behind the admin gate.
 */
const authorizePolicyAccess = async (args: {
  ctx: Context;
  policyId: string;
  action: string;
  onDenied: 'hide' | 'refuse';
}): Promise<void> => {
  const { ctx, policyId } = args;
  requireAuth(ctx);
  if (ctx.authUser.unrestricted) {
    await requireAdmin(ctx, args.action, null);
    return;
  }
  const found = await findPolicyScope({ policyId });
  if (found === null) throw policyNotFound(policyId);
  if ('organizationPublicId' in found) {
    await authorizeOrganizationPolicy({
      ctx,
      organizationPublicId: found.organizationPublicId,
      action: args.action,
      policyId,
      systemTags: found.systemTags,
    });
    return;
  }
  if (found.scope === null) {
    await authorizeGlobalPolicies({
      ctx,
      action: args.action,
      policy: { id: policyId, published: found.published },
    });
    return;
  }
  await authorizeResource({
    ctx,
    scope: found.scope,
    resourceType: 'policy',
    shownBy: readsShowing({ module: 'policies', noun: 'Policy' }),
    resourceId: policyId,
    action: args.action,
    onDenied: args.onDenied,
    label: 'Policy',
  });
};

/** Authorizes reading a policy a request body names. */
export const authorizeNamedPolicyRead = (args: {
  ctx: Context;
  policyId: string;
}): Promise<void> => {
  return authorizePolicyAccess({
    ...args,
    action: 'policies:GetPolicy',
    onDenied: 'hide',
  });
};

/** Authorizes the call, then holds the policy to its organization pin. */
export const authorizePolicy = async (args: {
  ctx: Context;
  action: string;
  onDenied: 'hide' | 'refuse';
}): Promise<void> => {
  const policyId = args.ctx.params.policy_id;
  await authorizePolicyAccess({ ...args, policyId });
  if (!policyPins.isPinned(args.ctx)) return;
  const found = await findPolicyScope({ policyId });
  policyPins.assertItem({
    ctx: args.ctx,
    item: found && {
      organization_id:
        'organizationPublicId' in found ? found.organizationPublicId : null,
    },
    notFound: () => {
      return policyNotFound(policyId);
    },
  });
};

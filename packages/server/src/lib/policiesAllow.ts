import { db } from '../db';
import { buildAuthority, type Grant } from '../middleware/authority';
import type { IsAllowedFn } from '../middleware/authProjectResolvers';
import { ownPoliciesGrant } from '../middleware/authScopedBoundary';
import { ownedBy, type PolicyDocument, type PolicySets } from './iam';
import { compileKnowledgeSearchPolicy } from './knowledgeSearchPolicy';
import type { GrantCarrier } from './policyCarrierRoles';
import { policySetsCoverPattern } from './policyGrantCoverage';
import { readScopePolicySets } from './scopePolicySets';
import type { SrnLink } from './srnEvaluation';

/** `grant` with `documents` beside its stored policies, owned by the pinned project. */
const withDeclared = (args: {
  grant: Grant;
  documents: readonly PolicyDocument[];
}): Grant => {
  const { grant, documents } = args;
  const { bound } = grant;
  if (documents.length === 0 || bound.allows !== 'policies') return grant;
  return {
    ...grant,
    bound: {
      allows: 'policies',
      load: async (pinned) => {
        const [stored = []] = await bound.load(pinned);
        return [
          [...stored, ...ownedBy({ owner: pinned, documents: [...documents] })],
        ];
      },
    },
  };
};

const policiesAuthority = (args: {
  carrier: GrantCarrier;
  policyIds: readonly string[] | null;
  projectPublicId: string;
  /** Documents a template declares and no stored policy holds yet. */
  declared?: readonly PolicyDocument[];
}) => {
  const caller = { type: 'caller', id: null } as const;
  return buildAuthority({
    terms: {
      credential: caller,
      pinned: args.projectPublicId,
      grant: withDeclared({
        grant: ownPoliciesGrant({
          carrier: args.carrier,
          principal: caller,
          policyIds: async () => {
            return args.policyIds;
          },
          actorId: null,
          owner: 'stored',
        }),
        documents: args.declared ?? [],
      }),
      caps: [],
      replayed: false,
    },
    db,
    callerContext: {},
  });
};

/** What `policyIds`, with any `declared` documents, allow inside one project. */
export type PoliciesReader = {
  isAllowed: IsAllowedFn;
  getPolicies: (projectPublicId: string) => Promise<PolicySets>;
  getSrnLinks: (name: string) => Promise<SrnLink[]>;
};

/**
 * `policyIds`, with any `declared` documents, inside one project, read as
 * {@link policiesAllow} reads them.
 */
export const policiesReader = (args: {
  carrier: GrantCarrier;
  policyIds: readonly string[] | null;
  projectPublicId: string;
  declared?: readonly PolicyDocument[];
}): PoliciesReader => {
  const { isAllowed, getPolicies, getSrnLinks } = policiesAuthority(args);
  return { isAllowed, getPolicies, getSrnLinks };
};

/**
 * Whether `policyIds` allow `action` on `resource` inside one project, read
 * as a resource's own grant is read when its work runs: the one reading of a
 * stated grant before anything runs under it, by `carrier`'s role.
 */
export const policiesAllow = (args: {
  carrier: GrantCarrier;
  policyIds: readonly string[] | null;
  projectPublicId: string;
  action: string;
  resource?: string;
  /** A resource's names, its identity first, when it also has a path alias. */
  resources?: string[];
}): Promise<boolean> => {
  const { isAllowed } = policiesAuthority(args);
  return isAllowed({
    projectPublicId: args.projectPublicId,
    action: args.action,
    resource: args.resource,
    resources: args.resources,
  });
};

/**
 * Whether `policyIds` allow `action` on every name `pattern` reaches inside
 * one project, as a writer's hold on a grant is read.
 */
export const policiesCoverPattern = async (args: {
  carrier: GrantCarrier;
  policyIds: readonly string[] | null;
  projectPublicId: string;
  action: string;
  pattern: string;
}): Promise<boolean> => {
  const { getPolicies } = policiesAuthority(args);
  return policySetsCoverPattern({
    sets: await getPolicies(args.projectPublicId),
    action: args.action,
    resource: args.pattern,
  });
};

/**
 * Whether `policyIds` let a knowledge search read anything inside one
 * project, compiled as a search under the grant compiles it.
 */
export const policiesSearchKnowledge = async (args: {
  carrier: GrantCarrier;
  policyIds: readonly string[] | null;
  projectPublicId: string;
}): Promise<boolean> => {
  const { getPolicies, getSrnLinks } = policiesAuthority(args);
  const policySets = await readScopePolicySets({
    context: {},
    getPolicies,
    getSrnLinks,
    projectPublicId: args.projectPublicId,
    projectIds: undefined,
  });
  return !compileKnowledgeSearchPolicy({ policySets }).forbidden;
};

import { globCovers, globOverlaps } from '@ttoss/iam';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type {
  OwnedPolicy,
  PolicyDocument,
  PolicyOwner,
  PolicySets,
  Statement,
} from './iam';
import { type StoredPolicy, storedPolicyOwner } from './organizationPolicies';
import type { LabeledPolicySets } from './permissions';
import {
  EVERY_PROJECT,
  POLICY_CARRIERS,
  type PolicyCarrier,
  type PolicyCarrierName,
} from './policyCarriers';
import {
  canonicalCondition,
  type GroupMembers,
  patternCovers,
  patternsOverlap,
  reachPatterns,
  withinCarrierProject,
} from './policyGrantPatterns';

const log = createDebug('naturali-engine:policyGrantCoverage');

/**
 * One of the writer's policy sets. `bindsCarrier` marks a set that caps every
 * check the carrier's own work makes too (an organization's attached
 * policies), so the run-time check decides its conditioned Deny.
 */
export type WriterSet = { policies: OwnedPolicy[]; bindsCarrier: boolean };

/**
 * A writer Allow covers a grant only unconditioned or under the very
 * condition the grant carries, and only within its own owner's reach; an
 * overlapping writer Deny leaves the grant uncovered, unless it is
 * conditioned and its set binds the carrier.
 */
const setCovers = (args: {
  set: WriterSet;
  grant: PolicyGrant;
  members: GroupMembers;
}): boolean => {
  const { action, resource, condition } = args.grant;
  const statements = args.set.policies.flatMap(({ owner, document }) => {
    return document.statement.map((statement) => {
      return { owner, statement };
    });
  });
  const denied = statements.some(({ statement }) => {
    return (
      statement.effect === 'Deny' &&
      !(args.set.bindsCarrier && statement.condition) &&
      statement.action.some((pattern) => {
        return globOverlaps({ a: pattern, b: action });
      }) &&
      (statement.resource ?? ['*']).some((pattern) => {
        return patternsOverlap(pattern, resource);
      })
    );
  });
  if (denied) return false;
  return statements.some(({ owner, statement }) => {
    const statementCondition = canonicalCondition(statement.condition);
    return (
      statement.effect === 'Allow' &&
      (statementCondition === '' || statementCondition === condition) &&
      statement.action.some((pattern) => {
        return globCovers({ outer: pattern, inner: action });
      }) &&
      (statement.resource ?? ['*']).some((pattern) => {
        return reachPatterns({ pattern, owner, members: args.members }).some(
          (reached) => {
            return patternCovers(reached, resource);
          }
        );
      })
    );
  });
};

export type UngrantedGrant = {
  policy_id: string;
  statement: number;
  action: string;
  resource: string;
};

type PolicyGrant = UngrantedGrant & { condition: string };

export type GrantedPolicy = {
  policyId: string;
  owner: PolicyOwner;
  document: PolicyDocument;
};

/** Each action-resource pair one Allow statement grants where its carrier acts. */
const statementGrants = (args: {
  policy: GrantedPolicy;
  index: number;
  statement: Statement;
  projectPublicId: string;
  members: GroupMembers;
}): PolicyGrant[] => {
  const { policy, index, statement, projectPublicId, members } = args;
  if (statement.effect !== 'Allow') return [];
  const condition = canonicalCondition(statement.condition);
  const resources = (statement.resource ?? ['*']).flatMap((pattern) => {
    return reachPatterns({ pattern, owner: policy.owner, members }).flatMap(
      (reached) => {
        return withinCarrierProject({ pattern: reached, projectPublicId });
      }
    );
  });
  return statement.action.flatMap((action) => {
    return [...new Set(resources)].map((resource) => {
      return {
        policy_id: policy.policyId,
        statement: index,
        action,
        resource,
        condition,
      };
    });
  });
};

/**
 * Every grant of `policies`, read inside `projectPublicId`, that some policy
 * set of the writer does not hold. A writer with no set holds nothing.
 */
export const findUncoveredGrants = (args: {
  writerSets: WriterSet[];
  policies: GrantedPolicy[];
  projectPublicId: string;
  members: GroupMembers;
}): UngrantedGrant[] => {
  const grants = args.policies.flatMap((policy) => {
    return policy.document.statement.flatMap((statement, index) => {
      return statementGrants({ ...args, policy, index, statement });
    });
  });
  return grants
    .filter((grant) => {
      return (
        args.writerSets.length === 0 ||
        !args.writerSets.every((set) => {
          return setCovers({ set, grant, members: args.members });
        })
      );
    })
    .map(({ condition: _condition, ...ungranted }) => {
      return ungranted;
    });
};

/** The member projects of every organization owning one of `owners`. */
const loadGroupMembers = async (
  owners: readonly PolicyOwner[]
): Promise<GroupMembers> => {
  const groups = [
    ...new Set(
      owners.flatMap((owner) => {
        return owner !== 'top' && owner.type === 'organization'
          ? [owner.id]
          : [];
      })
    ),
  ];
  if (groups.length === 0) return new Map();
  const projects = await db.Project.findAll({
    attributes: ['publicId'],
    include: [
      {
        model: db.Organization,
        as: 'organization',
        attributes: ['publicId'],
        where: { publicId: groups },
      },
    ],
    order: [['id', 'ASC']],
  });
  const members = new Map<string, string[]>();
  for (const project of projects) {
    const group = project.organization?.publicId as string;
    members.set(group, [
      ...(members.get(group) ?? []),
      project.publicId as string,
    ]);
  }
  return members;
};

/**
 * Whether every set allows `action` on every name the `resource` pattern
 * reaches, read as a writer's hold on a grant is: no set allows nothing.
 */
export const policySetsCoverPattern = async (args: {
  sets: PolicySets;
  action: string;
  resource: string;
}): Promise<boolean> => {
  if (args.sets.length === 0) return false;
  const members = await loadGroupMembers(
    args.sets.flat().map(({ owner }) => {
      return owner;
    })
  );
  const grant: PolicyGrant = {
    policy_id: '',
    statement: 0,
    action: args.action,
    resource: args.resource,
    condition: '',
  };
  return args.sets.every((policies) => {
    return setCovers({
      set: { policies, bindsCarrier: false },
      grant,
      members,
    });
  });
};

export type GetWriterPolicies = (
  projectPublicId: string
) => Promise<LabeledPolicySets>;

const writerSetsOf = (labeled: LabeledPolicySets): WriterSet[] => {
  return labeled.flatMap(({ principal, sets }) => {
    return sets.map((policies) => {
      return { policies, bindsCarrier: principal.type === 'organization' };
    });
  });
};

const findUncovered = async (args: {
  writerSets: WriterSet[];
  policies: GrantedPolicy[];
  projectPublicId: string;
}): Promise<UngrantedGrant[]> => {
  const members = await loadGroupMembers([
    ...args.policies.map(({ owner }) => {
      return owner;
    }),
    ...args.writerSets.flatMap(({ policies }) => {
      return policies.map(({ owner }) => {
        return owner;
      });
    }),
  ]);
  return findUncoveredGrants({ ...args, members });
};

/** A project policy reaches only its own project, wherever it is attached. */
const scopeOf = (args: { actsIn: string; policy: GrantedPolicy }): string => {
  return args.actsIn === EVERY_PROJECT &&
    args.policy.owner !== 'top' &&
    args.policy.owner.type === 'project'
    ? args.policy.owner.id
    : args.actsIn;
};

/**
 * The grants of `policies` the writer's sets do not cover, each scope's
 * against the sets for that scope.
 */
export const findUncoveredGrantsIn = async (args: {
  getWriterSets: (projectPublicId: string) => Promise<WriterSet[]>;
  actsIn: string[];
  policies: GrantedPolicy[];
}): Promise<UngrantedGrant[]> => {
  const byScope = new Map<string, GrantedPolicy[]>();
  for (const actsIn of args.actsIn) {
    for (const policy of args.policies) {
      const scope = scopeOf({ actsIn, policy });
      byScope.set(scope, [...(byScope.get(scope) ?? []), policy]);
    }
  }
  const ungranted: UngrantedGrant[] = [];
  for (const [projectPublicId, policies] of byScope) {
    const writerSets = await args.getWriterSets(projectPublicId);
    ungranted.push(
      ...(await findUncovered({ writerSets, policies, projectPublicId }))
    );
  }
  return ungranted;
};

/** A writer confined to one project holds nothing in `EVERY_PROJECT`. */
const assertCoveredIn = async (args: {
  getPolicies: GetWriterPolicies;
  actsIn: string[];
  policies: GrantedPolicy[];
}): Promise<void> => {
  const ungranted = await findUncoveredGrantsIn({
    getWriterSets: async (projectPublicId) => {
      return writerSetsOf(await args.getPolicies(projectPublicId));
    },
    actsIn: args.actsIn,
    policies: args.policies,
  });
  if (ungranted.length === 0) return;
  log('assertCoveredIn: refused ungranted=%o', ungranted);
  throw new DomainError(
    'POLICY_GRANT_NOT_HELD',
    'The policy grants permissions the caller does not hold.',
    { ungranted }
  );
};

export const loadGrantedPolicies = async (
  where: { id: number[] } | { publicId: string[] }
): Promise<GrantedPolicy[]> => {
  const rows = await db.Policy.findAll({
    where,
    include: [
      { model: db.Project, as: 'project', attributes: ['publicId'] },
      { model: db.Organization, as: 'organization', attributes: ['publicId'] },
    ],
  });
  return rows.map((row) => {
    return {
      policyId: row.publicId as string,
      owner: storedPolicyOwner(row as StoredPolicy),
      document: row.document as PolicyDocument,
    };
  });
};

/**
 * The one check every attach of policies to a carrier goes through, answered
 * by the carrier's `POLICY_CARRIERS` entry. `actsIn` is the carrier's project
 * public id, or `EVERY_PROJECT`.
 */
export const assertWriterMayAttach = async (args: {
  carrier: PolicyCarrierName;
  getPolicies: GetWriterPolicies;
  actsIn: string;
  policyIds: number[];
}): Promise<void> => {
  log(
    'assertWriterMayAttach: carrier=%s actsIn=%s policyIds=%o',
    args.carrier,
    args.actsIn,
    args.policyIds
  );
  const carrier: PolicyCarrier = POLICY_CARRIERS[args.carrier];
  if (carrier.attach === 'bounded_by_owner' || args.policyIds.length === 0) {
    return;
  }
  await assertCoveredIn({
    getPolicies: args.getPolicies,
    actsIn: [args.actsIn],
    policies: await loadGrantedPolicies({ id: args.policyIds }),
  });
};

/**
 * The one check every policy edit goes through: editing a policy a carrier
 * names attaches the new document again, wherever each carrier acts.
 */
export const assertWriterHoldsAttachedEdit = async (args: {
  getPolicies: GetWriterPolicies;
  policy: {
    id: number;
    publicId: string;
    projectPublicId: string | null;
    organizationPublicId: string | null;
  };
  document: PolicyDocument;
}): Promise<void> => {
  log('assertWriterHoldsAttachedEdit: policy=%s', args.policy.publicId);
  const carriers: PolicyCarrier[] = Object.values(POLICY_CARRIERS);
  const actsIn = await Promise.all(
    carriers.map((carrier) => {
      return carrier.actsIn(args.policy);
    })
  );
  const { projectPublicId, organizationPublicId } = args.policy;
  await assertCoveredIn({
    getPolicies: args.getPolicies,
    actsIn: [...new Set(actsIn.flat())],
    policies: [
      {
        policyId: args.policy.publicId,
        owner: storedPolicyOwner({
          document: args.document,
          project: projectPublicId ? { publicId: projectPublicId } : null,
          organization: organizationPublicId
            ? { publicId: organizationPublicId }
            : null,
        }),
        document: args.document,
      },
    ],
  });
};

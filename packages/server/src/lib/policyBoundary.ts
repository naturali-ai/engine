import createDebug from 'debug';

import { DomainError } from '../errors';
import type { PolicyDocument } from './iam';
import { EVERY_PROJECT } from './policyCarriers';
import {
  findUncoveredGrantsIn,
  loadGrantedPolicies,
  type UngrantedGrant,
} from './policyGrantCoverage';

const log = createDebug('naturali-engine:policyBoundary');

const allowsOf = (document: PolicyDocument): PolicyDocument => {
  return {
    ...document,
    statement: document.statement.filter(({ effect }) => {
      return effect === 'Allow';
    }),
  };
};

/**
 * Every grant of `policyIds` that `holderPolicyIds` do not hold where a
 * credential narrowed by them acts: `projectPublicId`, or every project when
 * `null`. A holder's `Deny` withholds the grants it meets unless `policyIds`
 * name its policy too, which carries it.
 */
export const findGrantsOutsidePolicies = async (args: {
  holderPolicyIds: string[];
  policyIds: string[];
  projectPublicId: string | null;
}): Promise<UngrantedGrant[]> => {
  const [holder, policies] = await Promise.all([
    loadGrantedPolicies({ publicId: args.holderPolicyIds }),
    loadGrantedPolicies({ publicId: args.policyIds }),
  ]);
  const held = holder.map(({ policyId, owner, document }) => {
    const carried = args.policyIds.includes(policyId);
    return { owner, document: carried ? allowsOf(document) : document };
  });
  const ungranted = await findUncoveredGrantsIn({
    getWriterSets: () => {
      return Promise.resolve([{ policies: held, bindsCarrier: false }]);
    },
    actsIn: [args.projectPublicId ?? EVERY_PROJECT],
    policies,
  });
  log(
    'findGrantsOutsidePolicies: holder=%o requested=%o ungranted=%d',
    args.holderPolicyIds,
    args.policyIds,
    ungranted.length
  );
  return ungranted;
};

const readPolicyIds = (args: { field: string; value: unknown }): string[] => {
  const { field, value } = args;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((id): id is string => {
      return typeof id === 'string' && id.length > 0;
    })
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${field} must be a non-empty list of policy ids.`,
      { field }
    );
  }
  return value;
};

/**
 * Whether a credential narrowed by `holderPolicyIds` may give another one
 * `policyIds`, by the comparison a key write runs. `authorizeRead` refuses a
 * policy the caller may not read, before any is compared.
 */
export const checkPolicyCoverage = async (args: {
  holderPolicyIds: unknown;
  policyIds: unknown;
  projectId: unknown;
  authorizeRead: (policyId: string) => Promise<void>;
}): Promise<{ covered: boolean; ungranted: UngrantedGrant[] }> => {
  const holderPolicyIds = readPolicyIds({
    field: 'holder_policy_ids',
    value: args.holderPolicyIds,
  });
  const policyIds = readPolicyIds({
    field: 'policy_ids',
    value: args.policyIds,
  });
  const { projectId } = args;
  if (projectId !== undefined && typeof projectId !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'project_id must be a string.', {
      field: 'project_id',
    });
  }
  for (const policyId of new Set([...holderPolicyIds, ...policyIds])) {
    await args.authorizeRead(policyId);
  }
  const ungranted = await findGrantsOutsidePolicies({
    holderPolicyIds,
    policyIds,
    projectPublicId: projectId ?? null,
  });
  return { covered: ungranted.length === 0, ungranted };
};

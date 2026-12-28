import { db } from '../db';
import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import type { QuotaScope } from './quotaShape';
import { agentReferences, aiProviderReferences } from './resourceReferences';

/**
 * What a `scope_ref` must name, per entity scope. Keyed by scope so a new entry
 * in `QUOTA_SCOPES` is a type error here until its lookup is declared — a scope
 * can never silently skip the existence check. `project` takes no ref, and
 * `organization` is no project's (`createOrganizationQuota`).
 */
const SCOPE_REF_TARGETS: Record<
  Exclude<QuotaScope, 'project' | 'organization'>,
  { label: string; find: (where: Record<string, unknown>) => Promise<unknown> }
> = {
  api_key: {
    label: 'an API key',
    find: (where) => {
      return db.ApiKey.findOne({ where, attributes: ['id'] });
    },
  },
  agent: {
    label: 'an agent',
    find: (where) => {
      return agentReferences.find({
        id: String(where.publicId),
        projectId: Number(where.projectId),
        reach: 'project',
      });
    },
  },
  actor: {
    label: 'an actor',
    find: (where) => {
      return findActor({ where, attributes: ['id'] });
    },
  },
  actor_group: {
    label: 'an actor group',
    find: (where) => {
      return db.ActorGroup.findOne({ where, attributes: ['id'] });
    },
  },
  ai_provider: {
    label: 'an AI provider',
    find: (where) => {
      return aiProviderReferences.find({
        id: String(where.publicId),
        projectId: Number(where.projectId),
        reach: 'shares',
      });
    },
  },
};

/**
 * Verifies `scopeRef` names an existing entity of the scope in the same
 * project. A null/undefined ref (applies to all entities of the scope) is
 * always valid. `project` scope never carries a ref. Throws VALIDATION_FAILED
 * on a mismatch.
 */
export const assertScopeRefValid = async (args: {
  projectId: number;
  scope: QuotaScope;
  scopeRef: string | null;
}): Promise<void> => {
  if (args.scope === 'organization') {
    throw new DomainError(
      'VALIDATION_FAILED',
      'scope "organization" is held by no project.'
    );
  }

  if (args.scopeRef == null) {
    if (args.scope === 'ai_provider') {
      throw new DomainError(
        'VALIDATION_FAILED',
        'scope "ai_provider" takes a scope_ref naming the provider.'
      );
    }
    return;
  }

  if (args.scope === 'project') {
    throw new DomainError(
      'VALIDATION_FAILED',
      'scope "project" does not take a scope_ref.'
    );
  }

  const target = SCOPE_REF_TARGETS[args.scope];
  const found = await target.find({
    publicId: args.scopeRef,
    projectId: args.projectId,
  });
  if (!found) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `scope_ref '${args.scopeRef}' does not reference ${target.label} in this project.`
    );
  }
};

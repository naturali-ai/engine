import type { Context } from 'src/Context';
import type { EmbeddingSpender } from 'src/lib/actionRuntimeNeeds';
import { resolveKnowledgePolicy } from 'src/lib/agentKnowledgeScopes';
import { projectSubject } from 'src/lib/callSubject';
import { projectEmbeddingBilling } from 'src/lib/embedding';
import { compileKnowledgeSearchPolicy } from 'src/lib/knowledgeSearchPolicy';
import type { PlaybookCaseRow } from 'src/lib/playbookCaseStore';
import { resolveRunAs } from 'src/lib/playbookExecutionWork';
import type { KnowledgeSearchAccess } from 'src/lib/playbookKnowledgeSearch';
import { assertProjectSpendWithinQuota } from 'src/lib/quotaGates';
import { readScopePolicySets } from 'src/lib/scopePolicySets';

import { requireAuth, resolveEmbeddingSpendProjectId } from './helpers';

/** The caller's `knowledge:SearchKnowledge` policy sets over `projectIds`. */
const callerKnowledgePolicySets = (args: {
  ctx: Context;
  projectIds?: number[];
  projectPublicId?: string;
}) => {
  requireAuth(args.ctx);
  return readScopePolicySets({
    context: args.ctx.authUser.callerContext,
    getPolicies: args.ctx.authUser.getPolicies,
    getSrnLinks: args.ctx.authUser.getSrnLinks,
    projectPublicId: args.projectPublicId,
    projectIds: args.projectIds,
  });
};

/** One query embedding, billed once, and only when there is a query to embed. */
const callerKnowledgeBilling = async (args: {
  ctx: Context;
  projectIds?: number[];
  query?: string;
  forAction: EmbeddingSpender;
}) => {
  const billedProjectId = args.query
    ? await resolveEmbeddingSpendProjectId({
        ctx: args.ctx,
        scope: args.projectIds,
        forAction: args.forAction,
      })
    : null;
  if (billedProjectId !== null) {
    await assertProjectSpendWithinQuota({
      subject: projectSubject({
        projectId: billedProjectId,
        apiKeyPublicId: null,
      }),
      spend: 'search',
    });
  }
  return projectEmbeddingBilling({ projectId: billedProjectId });
};

/** How the caller searches knowledge in one project. */
export const callerKnowledgeAccess = (args: {
  ctx: Context;
  query?: string;
  /** The action the route serves. */
  forAction: EmbeddingSpender;
}) => {
  return async (projectId: number): Promise<KnowledgeSearchAccess> => {
    const policy = compileKnowledgeSearchPolicy({
      policySets: await callerKnowledgePolicySets({
        ctx: args.ctx,
        projectIds: [projectId],
      }),
    });
    if (policy.forbidden) return { policy, embeddingBilling: null };
    return {
      policy,
      embeddingBilling: await callerKnowledgeBilling({
        ctx: args.ctx,
        projectIds: [projectId],
        query: args.query,
        forAction: args.forAction,
      }),
    };
  };
};

/**
 * How a case's knowledge is searched: under the authority its executors run
 * under, with a query billed to the playbook's project. The caller's own
 * policies neither widen nor narrow it.
 */
export const playbookCaseKnowledgeAccess = (args: { query?: string }) => {
  return async (row: PlaybookCaseRow): Promise<KnowledgeSearchAccess> => {
    const { authority } = await resolveRunAs({ row });
    const policy = await resolveKnowledgePolicy({
      authority,
      projectIds: [row.projectId],
      knowledgeProjectPublicId: row.project.publicId,
    });
    if (policy.forbidden || !args.query) {
      return { policy, embeddingBilling: null };
    }
    await assertProjectSpendWithinQuota({
      subject: projectSubject({
        projectId: row.projectId,
        apiKeyPublicId: null,
      }),
      spend: 'search',
    });
    return {
      policy,
      embeddingBilling: projectEmbeddingBilling({ projectId: row.projectId }),
    };
  };
};

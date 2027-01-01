import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import type { MemoryOwner } from 'src/lib/actorOwnership';
import { projectSubject } from 'src/lib/callSubject';
import { projectEmbeddingBilling } from 'src/lib/embedding';
import { firstProjectByPublicId } from 'src/lib/embeddingSpend';
import { searchKnowledge } from 'src/lib/knowledge';
import { compileKnowledgeSearchPolicy } from 'src/lib/knowledgeSearchPolicy';
import {
  resolveSimilaritySource,
  type SimilaritySource,
  type SimilaritySourceRef,
} from 'src/lib/knowledgeSimilaritySource';
import { assertProjectSpendWithinQuota } from 'src/lib/quotaGates';
import { readScopePolicySets } from 'src/lib/scopePolicySets';
import {
  hasStructuredFilter,
  readStructuredFilter,
  type StructuredFilter,
} from 'src/lib/structuredFilter';
import type { ContentReader } from 'src/lib/systemPathOwner';
import { hasTagFilter, readSystemTagFilter, readTagBag } from 'src/lib/tags';
import { meterKnowledgeSearch } from 'src/lib/usageSearchRecording';

import {
  requireAuth,
  resolveEmbeddingSpendProjectId,
  resolveReadProjectIds,
} from './helpers';
import { servedListActor } from './servedActor';
import { servedReader } from './servedContent';

/**
 * Whom a search serves. A served actor narrows both its memories and what the
 * engine wrote; an actor the call names narrows the memories alone.
 */
const knowledgeScope = (args: {
  ctx: Context;
  actorId: string | undefined;
}): { owner: MemoryOwner; reader: ContentReader } => {
  const actorId = servedListActor({
    ctx: args.ctx,
    actorId: args.actorId || undefined,
  });
  return {
    owner: actorId ? { actorId } : 'any',
    reader: servedReader(args.ctx),
  };
};

const knowledgeRouter = new Router<Context>();

type KnowledgeSearchBody = {
  project_id?: string;
  query?: string;
  similar_to_document_id?: string;
  similar_to_memory_id?: string;
  similar_to_task_id?: string;
  min_similarity?: number;
  rrf_k?: number;
  recency_half_life_days?: number;
  limit?: number;
  memory_store_ids?: string[];
  actor_id?: string;
  document_paths?: string[];
  document_ids?: string[];
  tags?: unknown;
  system_tags?: unknown;
  metadata?: unknown;
  include_documents?: boolean;
  include_memories?: boolean;
  include_tasks?: boolean;
};

/** One probe per search: a stored row's vector, or `query`, never both. */
const readSimilaritySourceRef = (
  body: KnowledgeSearchBody
): SimilaritySourceRef | undefined => {
  const refs: SimilaritySourceRef[] = [
    ...(body.similar_to_document_id === undefined
      ? []
      : [{ documentId: body.similar_to_document_id }]),
    ...(body.similar_to_memory_id === undefined
      ? []
      : [{ memoryId: body.similar_to_memory_id }]),
    ...(body.similar_to_task_id === undefined
      ? []
      : [{ taskId: body.similar_to_task_id }]),
  ];
  if (refs.length > 1) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'Only one of similar_to_document_id, similar_to_memory_id and similar_to_task_id can be set'
    );
  }
  const [ref] = refs;
  if (ref && body.query !== undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'query cannot be combined with a similar_to_* source'
    );
  }
  return ref;
};

const hasSearchFilters = (
  body: KnowledgeSearchBody,
  tagFilters: Array<Record<string, string> | undefined>,
  metadata: StructuredFilter | undefined
): boolean => {
  const hasDocumentFilters =
    (body.document_paths !== undefined && body.document_paths.length > 0) ||
    (body.document_ids !== undefined && body.document_ids.length > 0) ||
    hasStructuredFilter(metadata);
  const hasMemoryStoreFilters =
    body.memory_store_ids !== undefined && body.memory_store_ids.length > 0;
  return (
    Boolean(body.query) ||
    readSimilaritySourceRef(body) !== undefined ||
    hasDocumentFilters ||
    hasMemoryStoreFilters ||
    tagFilters.some(hasTagFilter)
  );
};

/**
 * Refused rather than answered `[]`: a search of no source is a request the
 * caller cannot have meant, and an empty result would read as "nothing
 * matched".
 */
const assertSomeSource = (body: KnowledgeSearchBody): void => {
  if (
    body.include_documents === false &&
    body.include_memories === false &&
    body.include_tasks === false
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'include_documents, include_memories and include_tasks cannot all be false'
    );
  }
};

/** Tasks are read only under the caller's compiled `tasks:GetTask`. */
const taskSource = (args: {
  body: KnowledgeSearchBody;
  taskWhere: Record<string, unknown> | null;
}): { policyWhere: Record<string, unknown> } | undefined => {
  if (args.body.include_tasks === false || args.taskWhere === null) {
    return undefined;
  }
  return { policyWhere: args.taskWhere };
};

/** The filters that narrow by what a row carries; a search of nothing is refused. */
const readSearchFilters = (body: KnowledgeSearchBody) => {
  const tags = readTagBag(body.tags);
  const systemTags = readSystemTagFilter(body.system_tags);
  const metadata = readStructuredFilter({
    name: 'metadata',
    value: body.metadata,
  });
  if (!hasSearchFilters(body, [tags, systemTags], metadata)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'At least one of query, tags, system_tags, metadata, memory_store_ids, document_paths, or document_ids is required'
    );
  }
  assertSomeSource(body);
  return { tags, systemTags, metadata };
};

/**
 * Runs a direct search as a run of the project its query is billed to, else of
 * the first in scope. A search work makes is its tool call's run already, and
 * an admin's unrestricted one names no project to count it in.
 */
const searchAsRun = async <T>(args: {
  ctx: Context;
  billedId: number | null;
  projectIds: number[] | undefined;
  search: () => Promise<T>;
}): Promise<T> => {
  const { billedId, projectIds, search } = args;
  if (args.ctx.authUser?.work || !projectIds?.length) return search();
  const projectId = billedId ?? (await firstProjectByPublicId({ projectIds }));
  return meterKnowledgeSearch({
    subject: projectSubject({ projectId, apiKeyPublicId: null }),
    search,
  });
};

knowledgeRouter.post('/knowledge/search', async (ctx: Context) => {
  requireAuth(ctx);

  const body = ctx.request.body as KnowledgeSearchBody;
  const filters = readSearchFilters(body);

  const projectIds = await resolveReadProjectIds({
    ctx,
    projectPublicId: body.project_id,
    action: 'knowledge:SearchKnowledge',
    resourceType: 'document',
  });

  const policySets = await readScopePolicySets({
    context: ctx.authUser.callerContext,
    getPolicies: ctx.authUser.getPolicies,
    getSrnLinks: ctx.authUser.getSrnLinks,
    projectPublicId: body.project_id,
    projectIds,
  });
  const scope = knowledgeScope({ ctx, actorId: body.actor_id });
  const sourceRef = readSimilaritySourceRef(body);
  const similarTo: SimilaritySource | undefined = sourceRef
    ? await resolveSimilaritySource({
        source: sourceRef,
        projectIds,
        policySets,
        reader: scope.reader,
      })
    : undefined;

  const policy = compileKnowledgeSearchPolicy({ policySets });
  if (policy.forbidden) {
    ctx.body = { results: [] };
    return;
  }

  // One query embedding, billed once, and only when there is a query to embed.
  const billedId = body.query
    ? await resolveEmbeddingSpendProjectId({
        ctx,
        scope: projectIds,
        forAction: 'knowledge:SearchKnowledge',
      })
    : null;
  if (billedId !== null) {
    await assertProjectSpendWithinQuota({
      subject: projectSubject({ projectId: billedId, apiKeyPublicId: null }),
      spend: 'search',
    });
  }

  const search = () => {
    return searchKnowledge({
      projectIds,
      embeddingBilling: projectEmbeddingBilling({ projectId: billedId }),
      policyWhere: policy.policyWhere,
      query: body.query,
      similarTo,
      minSimilarity: body.min_similarity,
      rrfK: body.rrf_k,
      recencyHalfLifeDays: body.recency_half_life_days,
      limit: body.limit,
      paths: body.document_paths,
      documentIds: body.document_ids,
      memoryStoreIds: body.memory_store_ids,
      ...scope,
      ...filters,
      includeDocuments: body.include_documents,
      includeMemories: policy.memoriesForbidden ? false : body.include_memories,
      tasks: taskSource({ body, taskWhere: policy.taskWhere }),
    });
  };
  ctx.body = {
    results: await searchAsRun({ ctx, billedId, projectIds, search }),
  };
});

export { knowledgeRouter };

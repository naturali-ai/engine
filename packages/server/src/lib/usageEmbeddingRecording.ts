import { randomUUID } from 'node:crypto';

import createDebug from 'debug';

import { db } from '../db';
import type { CallSubject } from './callSubject';
import type { EmbeddingSubject } from './embedding';
import { readEmbeddingInputTokenPriceUsd } from './embeddingPrice';
import { loggableError } from './loggableError';
import {
  buildEmbeddingComponents,
  computeComponentCostUsd,
  sumComponentCostUsd,
} from './priceCompute';
import { reportLostUsageEvent, withDurablePublicIds } from './usageEventWrite';
import {
  type GenerationEventAttribution,
  readGenerationEventAttribution,
} from './usageGenerationAttribution';
import { evaluateProjectThresholds } from './usageThresholds';
import { persistTokenEvent, type PricedComponent } from './usageTokenEvent';

const log = createDebug('naturali-engine:usage');

/**
 * The workload label every embedding event carries. Separate from the
 * generation and completion sources so a rollup can price retrieval and
 * ingestion apart from the turns that read them, and so quota
 * enforcement can tell a call the tenant configured from one the deployment
 * did.
 */
export const EMBEDDING_USAGE_SOURCE = 'embedding';

/**
 * Prices an embedding's one component from the deployment's configured rate.
 *
 * The price book is not consulted: an embedding carries no `AiProvider` row for
 * its provider-instance tier to match, and the rate lives beside the model it
 * prices instead (`embeddingPrice.ts`). `priceId` is null for the same reason —
 * no row explains this cost, the configuration does.
 */
const priceEmbeddingComponents = (args: {
  tokens: number;
}): PricedComponent[] => {
  const unitPrice = readEmbeddingInputTokenPriceUsd();
  return buildEmbeddingComponents({ tokens: args.tokens }).map((component) => {
    return {
      ...component,
      unitPrice,
      costUsd:
        unitPrice === null
          ? null
          : computeComponentCostUsd({
              quantity: component.quantity,
              unitPrice: Number(unitPrice),
            }),
      priceId: null,
    };
  });
};

const UNATTRIBUTED: GenerationEventAttribution = {
  orchestrationRunId: null,
  nodeId: null,
  agentId: null,
  generationId: null,
  generationPublicId: null,
  traceId: null,
  actorId: null,
  actorGroupPublicId: null,
  sessionId: null,
  triggerId: null,
  actionId: null,
  publisherProjectId: null,
};

/**
 * The attribution an embedding made for `generationId` is written with: the
 * generation's own when its record exists, else its public id alone, which
 * {@link withGenerationEmbeddingUsage} completes once the record commits. Read
 * by public id alone: a turn run in another project than its agent's spends in
 * the run's, while its record is the agent project's.
 */
const resolveEmbeddingAttribution = async (args: {
  generationId: string | null;
  sessionId: number | null;
}): Promise<GenerationEventAttribution> => {
  if (!args.generationId) {
    return { ...UNATTRIBUTED, sessionId: args.sessionId };
  }
  const generation = await db.Generation.findOne({
    where: { publicId: args.generationId },
  });
  return generation
    ? readGenerationEventAttribution(generation)
    : { ...UNATTRIBUTED, generationPublicId: args.generationId };
};

/**
 * Writes one `llm_tokens` usage event for a completed embedding call.
 *
 * The embedding stack is configured per deployment (`EMBEDDING_PROVIDER` /
 * `EMBEDDING_MODEL`), not by an `AiProvider` row, so the event bills against
 * the provider *slug* with `ai_provider_id = null` and is priced from
 * `EMBEDDING_INPUT_1M_TOKEN_PRICE_USD`; unset, it is unpriced (see
 * `embeddingPrice.ts`).
 *
 * Like a generation-less completion, an embedding call has no replay identity —
 * nothing re-delivers it and a retried request really did reach the provider —
 * so the idempotency key is unique per call (`embedding:{uuid}`).
 *
 * `subject` is who the call that needed the embedding is for. `generationId`
 * names the generation the embedding was made for — a retrieval ahead of an
 * agent's turn, a memory an agent writes — and is null for work no generation
 * runs. `embedded` names what was embedded.
 *
 * Never throws: metering is an observability side effect and must not fail the
 * call it measures. An embedding failure is already non-fatal on most callers
 * (a chunk is stored without a vector); a metering failure must not be worse.
 */
export const recordEmbeddingUsage = async (args: {
  subject: CallSubject;
  generationId: string | null;
  /** The end user's session of work no generation runs; see `EmbeddingBilling`. */
  sessionId: number | null;
  embedded: EmbeddingSubject;
  provider: string;
  model: string;
  tokens: number;
}): Promise<void> => {
  log(
    'recordEmbeddingUsage: projectId=%d generationId=%s provider=%s model=%s tokens=%d',
    args.subject.projectId,
    args.generationId,
    args.provider,
    args.model,
    args.tokens
  );
  try {
    const priced = priceEmbeddingComponents({ tokens: args.tokens });
    const costUsd = sumComponentCostUsd(
      priced.map((component) => {
        return component.costUsd;
      })
    );

    const {
      agentId: _agentId,
      actorId: _actorId,
      actorGroupPublicId: _actorGroupPublicId,
      ...attribution
    } = await resolveEmbeddingAttribution({
      generationId: args.generationId,
      sessionId: args.sessionId,
    });
    const created = await persistTokenEvent({
      subject: args.subject,
      attribution: {
        ...attribution,
        aiProviderId: null,
        documentId:
          args.embedded && 'documentId' in args.embedded
            ? args.embedded.documentId
            : null,
        memoryStoreId:
          args.embedded && 'memoryStoreId' in args.embedded
            ? args.embedded.memoryStoreId
            : null,
        source: EMBEDDING_USAGE_SOURCE,
      },
      idempotencyKey: `embedding:${randomUUID()}`,
      provider: args.provider,
      model: args.model,
      priced,
      costUsd,
    });
    log(
      'recordEmbeddingUsage: created=%s tokens=%d costUsd=%s',
      created,
      args.tokens,
      costUsd
    );

    // Same choke-point rule as every other meter: only a newly written event
    // can move a windowed total across a threshold.
    /* istanbul ignore else -- the key is a fresh uuid per call, so the write is
       never the idempotent no-op the other meters guard against */
    if (created) {
      await evaluateProjectThresholds({ projectId: args.subject.projectId });
    }
  } catch (error) {
    reportLostUsageEvent({
      recorder: 'recordEmbeddingUsage',
      detail: `projectId=${args.subject.projectId}`,
      error,
    });
  }
};

// Keyed by the generation alone, for the same reason as
// resolveEmbeddingAttribution: its events may be another project's.
type PendingEmbeddings = {
  generationPublicId: string;
  generationId: null;
  source: typeof EMBEDDING_USAGE_SOURCE;
};

// Counted first: most generations retrieve nothing, and they pay one indexed
// count rather than a generation read.
const linkPendingEmbeddings = async (where: PendingEmbeddings) => {
  if ((await db.UsageEvent.count({ where })) === 0) return;
  const generation = await db.Generation.findOne({
    where: { publicId: where.generationPublicId },
  });
  /* istanbul ignore if -- the record committed just before this read */
  if (!generation) return;
  await db.UsageEvent.update(
    await withDurablePublicIds({
      values: await readGenerationEventAttribution(generation),
    }),
    { where }
  );
};

/**
 * Wraps the write of a generation's record, the one step every generation
 * takes, so the embeddings made before it are attributed exactly when the
 * record exists: linked to the committed row, or stripped of the generation
 * they named when the write fails, leaving them billed to the project alone.
 *
 * Never throws on its own account: attribution is bookkeeping, and the write's
 * own outcome is what the caller receives.
 */
export const withGenerationEmbeddingUsage = async <
  RecordArgs extends { publicId: string },
  T,
>(args: {
  record: RecordArgs;
  create: (record: RecordArgs) => Promise<T>;
}): Promise<T> => {
  const pending: PendingEmbeddings = {
    generationPublicId: args.record.publicId,
    generationId: null,
    source: EMBEDDING_USAGE_SOURCE,
  };
  let created: T;
  try {
    created = await args.create(args.record);
  } catch (error) {
    await db.UsageEvent.update(
      { generationPublicId: null },
      { where: pending }
    ).catch((detachError) => {
      log(
        'withGenerationEmbeddingUsage: detach failed error=%o',
        loggableError(detachError)
      );
    });
    throw error;
  }
  await linkPendingEmbeddings(pending).catch((error) => {
    log(
      'withGenerationEmbeddingUsage: link failed error=%o',
      loggableError(error)
    );
  });
  return created;
};

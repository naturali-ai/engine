import createDebug from 'debug';

import { db } from '../db';
import {
  chunkPages,
  type ChunkStrategy,
  persistChunks,
  type PreparedChunk,
} from './chunking';
import type { Transaction } from './dbTransaction';
import { DOCUMENT_FAILURES } from './documentFailures';
import {
  type IngestionAttempt,
  NO_ATTEMPT,
  storedChunkIndexes,
  storeOwnedChunk,
  tryUpdateOwned,
  updateOwned,
} from './documentIngestionAttempt';
import { mapDocument } from './documentMapper';
import type { EmbeddingWriteAsk } from './embeddingAdmission';
import { emitResourceEvent } from './eventBus';
import { rethrowAsPathConflict } from './filePathConflict';
import type { GenerationEndUser } from './generationAttribution';
import type { MappedIngestionRule } from './ingestionRules';
import { loggableError } from './loggableError';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:documents');

export type IngestedDoc = InstanceType<(typeof db)['Document']> & {
  file?: InstanceType<(typeof db)['File']> & {
    project?: InstanceType<(typeof db)['Project']>;
  };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const fileProjectInclude = (): any[] => {
  return [
    {
      model: db.File,
      as: 'file',
      include: [{ model: db.Project, as: 'project' }],
    },
  ];
};

export const fetchIngestedDocById = (
  id: number,
  transaction?: Transaction
): Promise<IngestedDoc | null> => {
  return db.Document.findOne({
    where: { id },
    include: fileProjectInclude(),
    transaction,
  }) as Promise<IngestedDoc | null>;
};

/**
 * Emits the terminal ingestion event for a document. Every path that
 * settles an ingestion — the pipeline tail here, {@link failIngestion}, and the
 * recovery of a stalled document — ends in one of these, so a
 * subscriber learns that a document became queryable (or gave up) without
 * polling `GET /documents/{id}/status` and edge-triggering on the change.
 *
 * The document is re-read with its file and project because a settle site may
 * only hold the bare row, and the envelope needs the owning project. A document
 * whose project can no longer be resolved (its file was deleted underneath the
 * ingestion) emits nothing: an event is best-effort and must never fail the
 * write that produced it.
 */
export const emitIngestionSettled = async (args: {
  docId: number;
  type: 'documents.ingested' | 'documents.ingest_failed';
  data?: Record<string, unknown>;
}): Promise<void> => {
  const fetched = await fetchIngestedDocById(args.docId);
  const project = fetched?.file?.project;
  if (!fetched || !project) {
    log('emitIngestionSettled: no project for docId=%d — dropping', args.docId);
    return;
  }

  emitResourceEvent({
    type: args.type,
    projectId: project.id,
    projectPublicId: project.publicId,
    resourceType: 'document',
    resourceId: fetched.publicId,
    path: fetched.file?.path,
    data: { ...mapDocument(fetched), ...args.data },
  });
};

/**
 * The failure half of {@link emitIngestionSettled}, swallowing its own errors.
 * Its callers are failure handlers themselves — a rejected emit there would
 * replace the real ingestion error with a secondary one, or surface as an
 * unhandled rejection on the background path.
 */
export const emitIngestFailed = async (args: {
  docId: number;
  error: StoredError;
}): Promise<void> => {
  try {
    await emitIngestionSettled({
      docId: args.docId,
      type: 'documents.ingest_failed',
      data: { error: args.error },
    });
  } catch (error) {
    log(
      'emitIngestFailed: docId=%d error=%o',
      args.docId,
      loggableError(error)
    );
  }
};

/** Ends the attempt as failed, unless it no longer owns the document. */
export const failIngestion = async (args: {
  attempt: IngestionAttempt;
  error: StoredError;
}): Promise<boolean> => {
  const { attempt, error } = args;
  const failed = await tryUpdateOwned({
    attempt,
    values: { ...NO_ATTEMPT, status: 'failed', error },
  });
  if (failed) await emitIngestFailed({ docId: attempt.docId, error });
  return failed;
};

export type ChunkConfigInput = {
  chunkStrategy?: ChunkStrategy;
  chunkSize?: number;
  chunkOverlap?: number;
};

// Per-request chunk config wins; otherwise fall back to the converter rule's
// defaults, then to the pipeline default.
export const resolveChunkConfig = (
  args: ChunkConfigInput,
  rule: MappedIngestionRule | null
): { strategy: ChunkStrategy; chunkSize?: number; chunkOverlap?: number } => {
  const strategy = args.chunkStrategy ?? rule?.chunk_strategy ?? 'page';
  return {
    strategy: strategy as ChunkStrategy,
    chunkSize: args.chunkSize ?? rule?.chunk_size ?? undefined,
    chunkOverlap: args.chunkOverlap ?? rule?.chunk_overlap ?? undefined,
  };
};

/**
 * Persist chunks while keeping the document's progress state current.
 * Records the totals up front (so the status endpoint has a denominator) and
 * periodically rewrites `indexedChunks`, which also bumps `updatedAt` to keep
 * a long-running ingestion from looking stalled. These are typed
 * columns, not `metadata` — that bag is caller-owned and a `PATCH` replacing
 * it must never disturb ingestion progress. The chunks an interrupted run
 * already stored are neither embedded nor written again.
 */
const persistChunksWithProgress = async (args: {
  attempt: IngestionAttempt;
  projectId: number;
  totalPages: number;
  chunks: PreparedChunk[];
  endUser?: GenerationEndUser;
  ask: EmbeddingWriteAsk;
}): Promise<void> => {
  const { attempt, chunks } = args;
  const stored = await storedChunkIndexes({ attempt });
  const writeProgress = (indexed: number) => {
    return updateOwned({
      attempt,
      values: {
        totalPages: args.totalPages,
        totalChunks: chunks.length,
        indexedChunks: indexed,
      },
    });
  };

  await writeProgress(stored.size);

  let lastTouch = Date.now();
  await persistChunks({
    documentId: attempt.docId,
    projectId: args.projectId,
    chunks: chunks.filter((chunk) => {
      return !stored.has(chunk.chunkIndex);
    }),
    endUser: args.endUser,
    ask: args.ask,
    store: (chunk) => {
      return storeOwnedChunk({ attempt, chunk });
    },
    onProgress: async (completed) => {
      const indexed = stored.size + completed;
      const now = Date.now();
      if (now - lastTouch < 10_000 && indexed < chunks.length) return;
      lastTouch = now;
      await writeProgress(indexed);
    },
  });
};

/** Marks the document ready and files it at its path, together. */
const settleReady = (args: {
  attempt: IngestionAttempt;
  docPath: string;
  values: Record<string, unknown>;
}): Promise<void> => {
  const { attempt } = args;
  return db.sequelize.transaction(async (transaction) => {
    await updateOwned({
      attempt,
      values: { ...NO_ATTEMPT, status: 'ready', error: null, ...args.values },
      transaction,
    });
    const doc = await db.Document.findByPk(attempt.docId, {
      attributes: ['fileId'],
      rejectOnEmpty: true,
      transaction,
    });
    await db.File.update(
      { path: args.docPath },
      { where: { id: doc.fileId }, transaction }
    ).catch(rethrowAsPathConflict);
  });
};

/**
 * Finishes a document once its source pages are known — chunk, embed, mark
 * `ready` (or `failed` with `FILE_PARSE_FAILED` when there is no extractable
 * text), and emit the `documents.created` event. Every ingest ends here,
 * wherever its pages came from.
 */
export const finalizeIngestedPages = async (
  args: ChunkConfigInput & {
    attempt: IngestionAttempt;
    /** The document's project, read off its file — the embeddings are billed to it. */
    projectId: number;
    docPath: string;
    pages: { text: string; pageNumber?: number }[];
    rule: MappedIngestionRule | null;
    /** Who the ingest runs for; its embeddings are metered against them. */
    endUser?: GenerationEndUser;
    /** The ingest's admission ask, made when it was accepted. */
    ask: EmbeddingWriteAsk;
  }
): Promise<void> => {
  const { attempt } = args;
  const { docId } = attempt;

  if (args.pages.length === 0) {
    log('finalizeIngestedPages: no extractable text docId=%d', docId);
    await failIngestion({
      attempt,
      error: DOCUMENT_FAILURES.FILE_PARSE_FAILED,
    });
    return;
  }

  const chunkConfig = resolveChunkConfig(args, args.rule);
  const chunks = chunkPages({
    pages: args.pages,
    ...chunkConfig,
  });

  await persistChunksWithProgress({
    attempt,
    projectId: args.projectId,
    totalPages: args.pages.length,
    chunks,
    endUser: args.endUser,
    ask: args.ask,
  });

  await settleReady({
    attempt,
    docPath: args.docPath,
    values: {
      // Persist the effective chunk config so the document reads back the
      // settings it was ingested with (formation round-trip / drift
      // convergence).
      chunkStrategy: chunkConfig.strategy,
      chunkSize: chunkConfig.chunkSize ?? null,
      chunkOverlap: chunkConfig.chunkOverlap ?? null,
      totalPages: args.pages.length,
      totalChunks: chunks.length,
    },
  });

  log('finalizeIngestedPages: ready docId=%d chunks=%d', docId, chunks.length);

  const fetched = await fetchIngestedDocById(docId);
  const project = fetched?.file?.project;
  if (fetched && project) {
    emitResourceEvent({
      type: 'documents.created',
      projectId: project.id,
      projectPublicId: project.publicId,
      resourceType: 'document',
      resourceId: fetched.publicId,
      path: fetched.file?.path,
      data: {
        ...mapDocument(fetched),
        // A webhook payload uses the same names the REST response does.
        chunk_count: chunks.length,
      },
    });
  }

  // The document is now queryable — the event a fronting layer waits on.
  await emitIngestionSettled({
    docId,
    type: 'documents.ingested',
    data: { chunk_count: chunks.length },
  });
};

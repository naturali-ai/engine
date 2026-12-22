import createDebug from 'debug';

import { db } from '../db';
import { chunkPages, type ChunkStrategy, persistChunks } from './chunking';
import type { Transaction } from './dbTransaction';
import { DOCUMENT_FAILURES } from './documentFailures';
import { emitDocumentLifecycleEvent } from './documentLoaders';
import { mapDocument } from './documentMapper';
import type { EmbeddingWriteAsk } from './embeddingAdmission';
import { rethrowAsPathConflict } from './filePathConflict';
import type { GenerationEndUser } from './generationAttribution';
import type { MappedIngestionRule } from './ingestionRules';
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
  options?: { transaction?: Transaction }
): Promise<IngestedDoc | null> => {
  return db.Document.findOne({
    where: { id },
    include: fileProjectInclude(),
    transaction: options?.transaction,
  }) as Promise<IngestedDoc | null>;
};

/**
 * Stores the terminal ingestion event for a document, in the transaction that
 * settles it. Every path that settles an ingestion — the pipeline tail here,
 * the async-callback completion, the pipeline's catch-all, and the stall
 * sweeper — ends in one of these, so a subscriber learns that a document became
 * queryable (or gave up) without polling `GET /documents/{id}/status` and
 * edge-triggering on the change.
 *
 * A document whose project can no longer be resolved (its file was deleted
 * underneath the ingestion) emits nothing: no subscriber could be its own.
 */
const emitIngestionEvent = async (args: {
  docId: number;
  type: 'documents.created' | 'documents.ingested' | 'documents.ingest_failed';
  data: Record<string, unknown>;
  transaction: Transaction;
}): Promise<void> => {
  const { transaction } = args;
  const doc = await fetchIngestedDocById(args.docId, { transaction });
  if (!doc) return;
  await emitDocumentLifecycleEvent({
    type: args.type,
    doc,
    data: { ...mapDocument(doc), ...args.data },
    transaction,
  });
};

/**
 * Settles an ingestion as failed. `write` is the caller's update, which may
 * lose to another settle and then answers `false`: nothing is announced.
 */
export const failIngestion = async (args: {
  docId: number;
  error: StoredError;
  write: (settled: {
    columns: Record<string, unknown>;
    transaction: Transaction;
  }) => Promise<boolean>;
}): Promise<boolean> => {
  const columns = {
    status: 'failed',
    conversionAttemptId: null,
    pendingDocPath: null,
    error: args.error,
  };
  return db.sequelize.transaction(async (transaction) => {
    if (!(await args.write({ columns, transaction }))) return false;
    await emitIngestionEvent({
      docId: args.docId,
      type: 'documents.ingest_failed',
      data: { error: args.error },
      transaction,
    });
    return true;
  });
};

/** {@link failIngestion} of a document the caller alone settles. */
export const failIngestedDoc = async (args: {
  doc: InstanceType<(typeof db)['Document']>;
  error: StoredError;
}): Promise<void> => {
  await failIngestion({
    docId: args.doc.id as number,
    error: args.error,
    write: async ({ columns, transaction }) => {
      await args.doc.update(columns, { transaction });
      return true;
    },
  });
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
 * it must never disturb ingestion progress.
 */
const persistChunksWithProgress = async (args: {
  doc: InstanceType<(typeof db)['Document']>;
  docId: number;
  projectId: number;
  totalPages: number;
  chunks: { content: string; chunkIndex: number; pageNumber?: number }[];
  endUser?: GenerationEndUser;
  ask: EmbeddingWriteAsk;
}): Promise<void> => {
  const writeProgress = (indexed: number) => {
    return args.doc.update({
      totalPages: args.totalPages,
      totalChunks: args.chunks.length,
      indexedChunks: indexed,
    });
  };

  await writeProgress(0);

  let lastTouch = Date.now();
  await persistChunks({
    documentId: args.docId,
    projectId: args.projectId,
    chunks: args.chunks,
    endUser: args.endUser,
    ask: args.ask,
    onProgress: async (indexed) => {
      const now = Date.now();
      if (now - lastTouch < 10_000 && indexed < args.chunks.length) return;
      lastTouch = now;
      await writeProgress(indexed);
    },
  });
};

/**
 * Finishes a document once its source pages are known — chunk, embed, mark
 * `ready` (or `failed` with `FILE_PARSE_FAILED` when there is no extractable
 * text), and emit the `documents.created` event. Shared by the synchronous
 * pipeline tail (`documentIngestion.ts`) and the async-callback completion
 * path (`ingestionCallback.ts`), which both arrive here once pages are
 * available — the only difference is where the pages came from.
 */
export const finalizeIngestedPages = async (
  args: ChunkConfigInput & {
    doc: InstanceType<(typeof db)['Document']>;
    docId: number;
    /** The document's project, read off its file — the embeddings are billed to it. */
    projectId: number;
    docPath: string;
    pages: { text: string; pageNumber?: number }[];
    rule: MappedIngestionRule | null;
    /** Who the ingest runs for; its embeddings are metered against them. */
    endUser?: GenerationEndUser;
    /** The ingest's admission ask, made when it was enqueued. */
    ask: EmbeddingWriteAsk;
  }
): Promise<void> => {
  const { doc, docId } = args;

  if (args.pages.length === 0) {
    await failIngestedDoc({ doc, error: DOCUMENT_FAILURES.FILE_PARSE_FAILED });
    log('finalizeIngestedPages: no extractable text docId=%d', docId);
    return;
  }

  const chunkConfig = resolveChunkConfig(args, args.rule);
  const chunks = chunkPages({
    pages: args.pages,
    ...chunkConfig,
  });

  await persistChunksWithProgress({
    doc,
    docId,
    projectId: args.projectId,
    totalPages: args.pages.length,
    chunks,
    endUser: args.endUser,
    ask: args.ask,
  });

  const file = await db.File.findByPk(doc.fileId);
  if (file) {
    await file.update({ path: args.docPath }).catch(rethrowAsPathConflict);
  }

  await db.sequelize.transaction(async (transaction) => {
    await doc.update(
      {
        status: 'ready',
        conversionAttemptId: null,
        pendingDocPath: null,
        error: null,
        // Persist the effective chunk config so the document reads back the
        // settings it was ingested with (formation round-trip / drift
        // convergence).
        chunkStrategy: chunkConfig.strategy,
        chunkSize: chunkConfig.chunkSize ?? null,
        chunkOverlap: chunkConfig.chunkOverlap ?? null,
        totalPages: args.pages.length,
        totalChunks: chunks.length,
      },
      { transaction }
    );
    // `ingested` says the document is queryable, the event a fronting layer
    // waits on. A webhook payload uses the names the REST response does.
    for (const type of ['documents.created', 'documents.ingested'] as const) {
      await emitIngestionEvent({
        docId,
        type,
        data: { chunk_count: chunks.length },
        transaction,
      });
    }
  });

  log('finalizeIngestedPages: ready docId=%d chunks=%d', docId, chunks.length);
};

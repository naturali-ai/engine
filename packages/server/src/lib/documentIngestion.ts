import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { actorGroupOfWork } from './actorGroupCaps';
import { type CallSubject, resolveEndUserSubject } from './callSubject';
import type { ChunkStrategy } from './chunking';
import { withoutContentBoundTags } from './contentBoundTags';
import { assertCorpusWriteQuotas } from './corpusWriteQuotas';
import type { Transaction } from './dbTransaction';
import { newAttemptId, NO_ATTEMPT } from './documentIngestionAttempt';
import {
  fetchIngestedDocById,
  fileProjectInclude,
  type IngestedDoc,
} from './documentIngestionCore';
import { runIngestion } from './documentIngestionPipeline';
import {
  enqueueIngestion,
  type IngestionInput,
  wakeIngestions,
} from './documentIngestionQueue';
import { kickIngestionWorker } from './documentIngestionWorker';
import { ingestedDocumentPath, sourceFilename } from './documentIngestPath';
import {
  assertFileTypeIngestible,
  loadIngestibleFile,
} from './documentIngestSource';
import { countIndexedChunks } from './documentLoaders';
import { mapDocument } from './documentMapper';
import {
  askEmbeddingWrite,
  type EmbeddingWriteAsk,
} from './embeddingAdmission';
import { assertFilePathFree } from './filePathConflict';
import {
  assertCallerEndUser,
  type GenerationEndUser,
} from './generationAttribution';
import { principalOfAuthority } from './principals';
import { contentReader } from './systemPathOwner';
import { isUniqueViolation } from './uniqueViolation';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:documents');

// Files larger than this cannot be ingested synchronously (`?wait=true`):
// parsing + embedding a large file blocks the request long enough to time out
// behind most proxies. Configurable via SYNC_INGESTION_MAX_BYTES.
const SYNC_INGESTION_DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

const getSyncIngestionMaxBytes = (): number => {
  const raw = process.env.SYNC_INGESTION_MAX_BYTES;
  if (!raw) return SYNC_INGESTION_DEFAULT_MAX_BYTES;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : SYNC_INGESTION_DEFAULT_MAX_BYTES;
};

const assertSyncIngestible = (
  file: InstanceType<(typeof db)['File']>
): void => {
  const max = getSyncIngestionMaxBytes();
  const size = file.size ?? 0;
  if (size > max) {
    throw new DomainError(
      'FILE_TOO_LARGE_FOR_SYNC',
      `File is ${size} bytes, which exceeds the ${max}-byte synchronous ingestion limit.`
    );
  }
};

/** The unique violation of a file that already backs a document, named. */
const rethrowAsAlreadyIngested = async (args: {
  error: unknown;
  file: InstanceType<(typeof db)['File']>;
}): Promise<never> => {
  const { error, file } = args;
  if (!isUniqueViolation(error)) throw error;
  const existing = await db.Document.findOne({ where: { fileId: file.id } });
  throw new DomainError(
    'FILE_ALREADY_INGESTED',
    `File '${file.publicId}' already backs Document '${existing?.publicId}'.`,
    { file_id: file.publicId, document_id: existing?.publicId }
  );
};

/** An ingest answer: the document plus the chunks indexed so far. */
const toIngestedRecord = async (args: {
  docId: number;
  transaction?: Transaction;
}) => {
  const { docId, transaction } = args;
  const fetched = await fetchIngestedDocById(docId, transaction);
  return {
    ...mapDocument(fetched!),
    chunk_count: await countIndexedChunks({ documentId: docId, transaction }),
  };
};

/**
 * Writes the document and starts its ingest: within the request under `wait`,
 * else as an item of the queue committed with the document. A worker may claim
 * the item as soon as it commits and move the document to `processing`, so the
 * `202` answer is read in the same transaction.
 */
const startDocumentIngestion = async (args: {
  /** Writes the document as owned by the attempt, and answers its id. */
  write: (args: {
    attemptId: string;
    transaction: Transaction;
  }) => Promise<number>;
  projectId: number;
  input: IngestionInput;
  runAsync: boolean;
  /** Asked before the document is written. */
  ask: EmbeddingWriteAsk;
}) => {
  const { ask, input, projectId, runAsync } = args;
  const attemptId = newAttemptId();
  const accepted = await db.sequelize.transaction(async (transaction) => {
    const docId = await args.write({ attemptId, transaction });
    if (!runAsync) return { docId, answer: null };
    await enqueueIngestion({
      attempt: { docId, attemptId },
      projectId,
      input,
      transaction,
    });
    return { docId, answer: await toIngestedRecord({ docId, transaction }) };
  });
  if (accepted.answer) {
    kickIngestionWorker();
    return accepted.answer;
  }
  await runIngestion({
    attempt: { docId: accepted.docId, attemptId },
    run: { mode: 'inline', input, ask },
  });
  return toIngestedRecord({ docId: accepted.docId });
};

/** Whom an ingest is held to: its end user, in the group its request acts in. */
const ingestSubject = async (args: {
  projectId: number;
  endUser: GenerationEndUser;
  authority: WorkAuthority | null;
}): Promise<CallSubject> => {
  const { subject } = await resolveEndUserSubject({
    projectId: args.projectId,
    agent: null,
    endUser: {
      ...args.endUser,
      actorGroupId: actorGroupOfWork(args.authority),
    },
  });
  return subject;
};

/**
 * Validate the file and create a Document record. When `wait` is false
 * (default) the ingest is queued and the document is returned with `status=pending` (HTTP 202). When `wait` is
 * true the pipeline runs synchronously and the document is returned with
 * `status=ready` (HTTP 201).
 */
export const enqueueDocumentIngestion = async (args: {
  fileId: string;
  projectId: number;
  pathPrefix?: string;
  tags?: Record<string, string>;
  chunkStrategy?: ChunkStrategy;
  chunkSize?: number;
  chunkOverlap?: number;
  wait?: boolean;
  /** Who the ingest runs for, validated by the route (`assertCallerEndUser`). */
  endUser: GenerationEndUser;
  /** The ingest request's authority, which the converter runs under. */
  authority: WorkAuthority | null;
}) => {
  const runAsync = args.wait !== true;

  await assertCallerEndUser({
    ...args.endUser,
    projectId: args.projectId,
    authority: args.authority,
  });

  log(
    'enqueueDocumentIngestion: fileId=%s projectId=%d strategy=%s wait=%s',
    args.fileId,
    args.projectId,
    args.chunkStrategy ?? 'page',
    !runAsync
  );

  const file = await loadIngestibleFile({
    ...args,
    reader: contentReader(args.authority?.actor),
  });

  if (!runAsync) {
    assertSyncIngestible(file);
  }

  // On the footprint as last measured, which is what stops an over-cap project
  // from indexing more.
  const subject = await ingestSubject({ ...args, projectId: args.projectId });
  await assertCorpusWriteQuotas({ subject, addedBytes: 0 });
  const ask = await askEmbeddingWrite({
    projectId: args.projectId,
    principal: principalOfAuthority(args.authority),
    work: 'The document ingest',
  });

  const filename = sourceFilename(file);
  const docPath = ingestedDocumentPath({
    pathPrefix: args.pathPrefix,
    filename,
  });

  // Filed only once the source converts, which may be long after this answer:
  // a path taken now is refused now rather than as a failed document later.
  await assertFilePathFree({
    projectId: file.projectId,
    path: docPath,
    exceptFileId: file.id as number,
  });

  try {
    return await startDocumentIngestion({
      write: async ({ attemptId, transaction }) => {
        const doc = await db.Document.create(
          {
            fileId: file.id,
            title: filename,
            status: 'pending',
            tags: args.tags ?? null,
            ingestionAttemptId: attemptId,
          },
          { transaction }
        );
        return doc.id as number;
      },
      projectId: args.projectId,
      input: {
        docPath,
        chunkStrategy: args.chunkStrategy,
        chunkSize: args.chunkSize,
        chunkOverlap: args.chunkOverlap,
        endUser: args.endUser,
        authority: args.authority,
      },
      runAsync,
      ask,
    });
  } catch (error) {
    return rethrowAsAlreadyIngested({ error, file });
  }
};

const ensureReingestibleFile = async (args: {
  id: string;
  file?: IngestedDoc['file'];
}): Promise<NonNullable<IngestedDoc['file']>> => {
  const { file } = args;
  if (!file) {
    throw new DomainError(
      'FILE_NOT_FOUND',
      `Document '${args.id}' has no underlying file to re-ingest.`
    );
  }

  await assertFileTypeIngestible({
    fileId: file.publicId,
    projectId: file.projectId,
    contentType: file.contentType,
  });

  return file;
};

/**
 * Re-run ingestion for an existing document against its already-stored source
 * file. Clears the existing chunks, resets the document to
 * `pending`, then runs the same pipeline as the initial ingestion. Useful to
 * recover a stuck document or re-process with a different chunk strategy.
 * Returns `null` when the document does not exist.
 */
export const reingestDocument = async (args: {
  id: string;
  chunkStrategy?: ChunkStrategy;
  chunkSize?: number;
  chunkOverlap?: number;
  wait?: boolean;
  /** Who the re-ingest runs for, validated by the route. */
  endUser: GenerationEndUser;
  /** The ingest request's authority, which the converter runs under. */
  authority: WorkAuthority | null;
}) => {
  const doc = (await db.Document.findOne({
    where: { publicId: args.id },
    include: fileProjectInclude(),
  })) as IngestedDoc | null;

  if (!doc) return null;

  const file = await ensureReingestibleFile({ id: args.id, file: doc.file });
  await assertCallerEndUser({
    ...args.endUser,
    projectId: file.projectId,
    authority: args.authority,
  });

  const runAsync = args.wait !== true;
  if (!runAsync) {
    assertSyncIngestible(file);
  }

  const subject = await ingestSubject({ ...args, projectId: file.projectId });
  await assertCorpusWriteQuotas({ subject, addedBytes: 0 });
  const ask = await askEmbeddingWrite({
    projectId: file.projectId,
    principal: principalOfAuthority(args.authority),
    work: `The re-ingest of document ${args.id}`,
  });

  log(
    'reingestDocument: id=%s wait=%s strategy=%s',
    args.id,
    !runAsync,
    args.chunkStrategy ?? 'page'
  );

  const docId = doc.id as number;

  return startDocumentIngestion({
    write: async ({ attemptId, transaction }) => {
      // The new attempt takes the document over first: from then on the ingest
      // it supersedes stores no chunk among the ones cleared here.
      await doc.update(
        {
          ...NO_ATTEMPT,
          ingestionAttemptId: attemptId,
          status: 'pending',
          error: null,
          totalPages: null,
          totalChunks: null,
          indexedChunks: null,
          // The text is about to be read again from the source, so a judgment
          // about the text it replaces no longer holds.
          tags: withoutContentBoundTags({
            keys: doc.file?.project?.contentBoundTagKeys ?? [],
            tags: doc.tags,
          }),
        },
        { transaction }
      );
      await db.DocumentChunk.destroy({
        where: { documentId: docId },
        transaction,
      });
      // One waiting for its converter would hold the thread to its deadline.
      await wakeIngestions({ docId, transaction });
      return docId;
    },
    projectId: file.projectId,
    input: {
      docPath: file.path ?? `/${file.filename ?? 'document'}`,
      chunkStrategy: args.chunkStrategy,
      chunkSize: args.chunkSize,
      chunkOverlap: args.chunkOverlap,
      endUser: args.endUser,
      authority: args.authority,
    },
    runAsync,
    ask,
  });
};

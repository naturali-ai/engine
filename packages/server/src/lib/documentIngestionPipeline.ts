import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { actorGroupOfWork } from './actorGroupCaps';
import type { SourcePage } from './chunking';
import { DOCUMENT_FAILURES, ingestionFailure } from './documentFailures';
import {
  findOwnedDocument,
  INGESTION_SUPERSEDED,
  type IngestionAttempt,
  updateOwned,
} from './documentIngestionAttempt';
import {
  failIngestion,
  finalizeIngestedPages,
  resolveChunkConfig,
} from './documentIngestionCore';
import type { IngestionInput } from './documentIngestionQueue';
import {
  askOfAcceptedIngest,
  type EmbeddingWriteAsk,
} from './embeddingAdmission';
import type { MappedIngestionRule } from './ingestionRules';
import { loggableError } from './loggableError';
import { resolveSourcePages } from './sourcePageResolver';

const log = createDebug('naturali-engine:documents');

/**
 * How an ingest runs: `inline` within its `wait: true` request, which waits for
 * no callback and is not run again; `queued` as an item, which may.
 */
export type IngestionRun =
  | { mode: 'inline'; input: IngestionInput; ask: EmbeddingWriteAsk }
  | { mode: 'queued'; input: IngestionInput | null };

/** `deferred`: the converter answers later, through its callback. */
export type IngestionOutcome = 'settled' | 'deferred';

type RunArgs = { attempt: IngestionAttempt; run: IngestionRun };
type DocumentRow = InstanceType<(typeof db)['Document']>;

const askOf = (args: RunArgs & { projectId: number }): EmbeddingWriteAsk => {
  return args.run.mode === 'inline'
    ? args.run.ask
    : askOfAcceptedIngest({
        projectId: args.projectId,
        attemptId: args.attempt.attemptId,
      });
};

/** Records the converter's answer, or its deferral, before anything uses it. */
const recordConversion = async (args: {
  attempt: IngestionAttempt;
  input: IngestionInput;
  rule: MappedIngestionRule;
  /** Null when the converter deferred. */
  pages: SourcePage[] | null;
}): Promise<void> => {
  const { attempt, input, pages } = args;
  const chunkConfig = resolveChunkConfig(input, args.rule);
  await updateOwned({
    attempt,
    values: {
      convertedPages: pages,
      conversionAttemptId: pages ? null : attempt.attemptId,
      pendingDocPath: input.docPath,
      pendingSessionId: input.endUser.sessionId ?? null,
      pendingActorId: input.endUser.actorId ?? null,
      pendingActorGroupId: actorGroupOfWork(input.authority),
      chunkStrategy: chunkConfig.strategy,
      chunkSize: chunkConfig.chunkSize ?? null,
      chunkOverlap: chunkConfig.chunkOverlap ?? null,
    },
  });
};

/** Indexes the converter's recorded answer, as the ingest that got it would. */
const indexConverted = async (
  args: RunArgs & { doc: DocumentRow; projectId: number; pages: SourcePage[] }
): Promise<void> => {
  const { doc } = args;
  await finalizeIngestedPages({
    attempt: args.attempt,
    projectId: args.projectId,
    docPath: doc.pendingDocPath ?? `/${doc.publicId}`,
    pages: args.pages,
    rule: null,
    chunkStrategy: doc.chunkStrategy ?? undefined,
    chunkSize: doc.chunkSize ?? undefined,
    chunkOverlap: doc.chunkOverlap ?? undefined,
    endUser: {
      sessionId: doc.pendingSessionId,
      actorId: doc.pendingActorId,
      actorGroupId: doc.pendingActorGroupId,
    },
    ask: askOf(args),
  });
};

const convertAndIndex = async (
  args: RunArgs & {
    doc: DocumentRow;
    file: InstanceType<(typeof db)['File']>;
    input: IngestionInput;
  }
): Promise<IngestionOutcome> => {
  const { attempt, file, input, run } = args;
  await updateOwned({ attempt, values: { status: 'processing' } });

  const resolved = await resolveSourcePages(file, {
    documentId: args.doc.publicId,
    attemptId: attempt.attemptId,
    endUser: input.endUser,
    authority: input.authority,
  });

  if (resolved.status === 'pending') {
    if (run.mode === 'inline') {
      throw new DomainError(
        'CONVERTER_FAILED',
        `Converter '${resolved.converterId}' deferred with { status: "pending" }, which synchronous ingestion (?wait=true) cannot wait for.`
      );
    }
    await recordConversion({
      attempt,
      input,
      rule: resolved.rule,
      pages: null,
    });
    return 'deferred';
  }

  // A rule is answered only when its converter ran.
  if (run.mode === 'queued' && resolved.rule) {
    await recordConversion({
      attempt,
      input,
      rule: resolved.rule,
      pages: resolved.pages,
    });
  }

  await finalizeIngestedPages({
    ...input,
    endUser: {
      ...input.endUser,
      actorGroupId: actorGroupOfWork(input.authority),
    },
    attempt,
    projectId: file.projectId,
    pages: resolved.pages,
    rule: resolved.rule,
    ask: askOf({ ...args, projectId: file.projectId }),
  });
  return 'settled';
};

/** Takes the ingest up from what its document records. */
const advance = async (args: RunArgs): Promise<IngestionOutcome> => {
  const { attempt, run } = args;
  const doc = await findOwnedDocument({ attempt });
  if (!doc) return 'settled';
  if (doc.conversionAttemptId) return 'deferred';

  const file = await db.File.findByPk(doc.fileId, {
    include: [{ model: db.Project, as: 'project' }],
  });
  if (!file) {
    await failIngestion({ attempt, error: DOCUMENT_FAILURES.FILE_NOT_FOUND });
    return 'settled';
  }

  if (doc.convertedPages) {
    const { projectId } = file;
    await indexConverted({
      ...args,
      doc,
      projectId,
      pages: doc.convertedPages,
    });
    return 'settled';
  }
  if (!run.input) {
    throw new Error(`Ingestion ${attempt.attemptId} states nothing to run.`);
  }
  return convertAndIndex({ ...args, doc, file, input: run.input });
};

/**
 * Runs an ingest to its end, or to its converter's deferral. A failure is the
 * document's outcome, recorded on it; only one that cannot be recorded throws.
 */
export const runIngestion = async (
  args: RunArgs
): Promise<IngestionOutcome> => {
  const { attempt } = args;
  log('runIngestion: %o mode=%s', attempt, args.run.mode);
  try {
    return await advance(args);
  } catch (error) {
    if (error === INGESTION_SUPERSEDED) {
      log('runIngestion: superseded %o', attempt);
      return 'settled';
    }
    log('runIngestion: failed %o %o', attempt, loggableError(error));
    await failIngestion({ attempt, error: ingestionFailure(error) });
    return 'settled';
  }
};

import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import type { SourcePage } from './chunking';
import { parseConverterOutput } from './converterInvocation';
import { ingestionFailure } from './documentFailures';
import { NO_ATTEMPT } from './documentIngestionAttempt';
import { emitIngestFailed } from './documentIngestionCore';
import { enqueueIngestion, wakeIngestions } from './documentIngestionQueue';
import { kickIngestionWorker } from './documentIngestionWorker';
import { verifyIngestionCallbackToken } from './ingestionCallbackToken';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:documents');

const parsePages = (output: unknown): SourcePage[] => {
  const outcome = parseConverterOutput(output);
  if (outcome.status === 'pending') {
    throw new DomainError(
      'CONVERTER_OUTPUT_INVALID',
      'A callback cannot itself defer with { status: "pending" }.'
    );
  }
  return outcome.pages;
};

/**
 * Ends the wait for `attemptId`'s conversion with `values`, so exactly one
 * caller does: a replay of the callback, a superseded attempt and one past its
 * deadline each find no matching row.
 */
const endConversion = async (args: {
  doc: InstanceType<(typeof db)['Document']>;
  attemptId: string;
  projectId: number;
  values: Record<string, unknown>;
  /** Why the conversion ends the ingest; null queues its pages for indexing. */
  failure: StoredError | null;
}): Promise<void> => {
  const { attemptId, doc } = args;
  const docId = doc.id as number;
  await db.sequelize.transaction(async (transaction) => {
    const [ended] = await db.Document.update(args.values, {
      where: {
        id: docId,
        status: 'processing',
        conversionAttemptId: attemptId,
      },
      transaction,
    });
    if (ended === 0) {
      throw new DomainError(
        'INGESTION_CALLBACK_CONFLICT',
        `Document '${doc.publicId}' is no longer awaiting conversion attempt '${attemptId}' (already completed, timed out, or superseded by a re-ingest).`
      );
    }
    if (args.failure) {
      await emitIngestFailed({ docId, error: args.failure, transaction });
    } else {
      // A no-op beside the attempt's parked item. A document the previous
      // release left waiting has none.
      await enqueueIngestion({
        attempt: { docId, attemptId },
        projectId: args.projectId,
        input: null,
        transaction,
      });
    }
    await wakeIngestions({ docId, transaction });
  });
};

/**
 * Accepts an async conversion delivered by an external converter to
 * `POST /documents/:id/ingestion-callback`: stores the pages and wakes the
 * document's queued ingest, which indexes them. Token-authed rather than
 * IAM-gated (the converter is not a naturali engine principal — see
 * ingestionCallbackToken.ts). Accepted only while the document still awaits the
 * exact attempt the token was minted for; anything else is refused with
 * `INGESTION_CALLBACK_CONFLICT` rather than corrupting a later attempt.
 */
export const completeIngestionCallback = async (args: {
  documentId: string;
  token: string;
  output: unknown;
}): Promise<void> => {
  log('completeIngestionCallback: documentId=%s', args.documentId);

  const doc = await db.Document.findOne({
    where: { publicId: args.documentId },
    include: [{ model: db.File, as: 'file' }],
  });
  if (!doc) {
    throw notFound({ noun: 'Document', id: args.documentId });
  }

  const verified = verifyIngestionCallbackToken({
    token: args.token,
    documentId: args.documentId,
  });
  if (!verified) {
    throw new DomainError(
      'INGESTION_CALLBACK_INVALID_TOKEN',
      'The ingestion-callback token is invalid or does not match this document.'
    );
  }

  const { attemptId } = verified;
  const conversion = { doc, attemptId, projectId: doc.file.projectId };
  let pages: SourcePage[];
  try {
    pages = parsePages(args.output);
  } catch (error) {
    const failure = ingestionFailure(error);
    await endConversion({
      ...conversion,
      values: { ...NO_ATTEMPT, status: 'failed', error: failure },
      failure,
    });
    throw error;
  }

  await endConversion({
    ...conversion,
    values: {
      convertedPages: pages,
      conversionAttemptId: null,
      ingestionAttemptId: attemptId,
    },
    failure: null,
  });
  kickIngestionWorker();
};

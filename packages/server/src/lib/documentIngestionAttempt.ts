import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';

import { db } from '../db';
import { createChunk, type EmbeddedChunk } from './chunking';
import type { Transaction } from './dbTransaction';

/**
 * One ingest of one document. The document names the attempt that owns it, and
 * every write of an ingest goes through here, conditional on it: a re-ingest,
 * a withdrawal or the attempt's own end leaves the others nothing to change.
 */
export type IngestionAttempt = { docId: number; attemptId: string };

/** Thrown by a write of an attempt that no longer owns its document. */
export const INGESTION_SUPERSEDED = new Error(
  'The ingestion no longer owns its document.'
);

export const newAttemptId = (): string => {
  return generatePublicId(PUBLIC_ID_PREFIXES.ingestionAttempt);
};

/** What a settled document keeps of its ingest: nothing. */
export const NO_ATTEMPT = {
  ingestionAttemptId: null,
  conversionAttemptId: null,
  pendingDocPath: null,
  convertedPages: null,
};

const ownedBy = (attempt: IngestionAttempt) => {
  return {
    id: attempt.docId,
    ingestionAttemptId: attempt.attemptId,
    status: ['pending', 'processing'],
  };
};

/** The attempt's document, converted pages included; null once superseded. */
export const findOwnedDocument = (args: {
  attempt: IngestionAttempt;
}): Promise<InstanceType<(typeof db)['Document']> | null> => {
  return db.Document.unscoped().findOne({ where: ownedBy(args.attempt) });
};

/** Writes the document while the attempt owns it; answers whether it did. */
export const tryUpdateOwned = async (args: {
  attempt: IngestionAttempt;
  values: Record<string, unknown>;
  transaction?: Transaction;
}): Promise<boolean> => {
  const [updated] = await db.Document.update(args.values, {
    where: ownedBy(args.attempt),
    transaction: args.transaction,
  });
  return updated > 0;
};

export const updateOwned = async (
  args: Parameters<typeof tryUpdateOwned>[0]
): Promise<void> => {
  if (!(await tryUpdateOwned(args))) throw INGESTION_SUPERSEDED;
};

/**
 * Whether the attempt still waits for its converter's callback. The row lock
 * waits for a callback or re-ingest being written, so its answer is final for
 * whatever was committed or under way before.
 */
export const awaitsCallback = (args: {
  attempt: IngestionAttempt;
}): Promise<boolean> => {
  return db.sequelize.transaction(async (transaction) => {
    const doc = await db.Document.findOne({
      attributes: ['conversionAttemptId'],
      where: ownedBy(args.attempt),
      lock: true,
      transaction,
    });
    return Boolean(doc?.conversionAttemptId);
  });
};

/** The chunks already written, which a run after an interruption keeps. */
export const storedChunkIndexes = async (args: {
  attempt: IngestionAttempt;
}): Promise<Set<number>> => {
  const chunks = await db.DocumentChunk.findAll({
    attributes: ['chunkIndex'],
    where: { documentId: args.attempt.docId },
  });
  return new Set(
    chunks.map((chunk) => {
      return chunk.chunkIndex;
    })
  );
};

/**
 * Writes a chunk once. The document's row lock serializes the attempt's
 * writers, so two workers on one interrupted ingest leave one row per chunk.
 */
export const storeOwnedChunk = async (args: {
  attempt: IngestionAttempt;
  chunk: EmbeddedChunk;
}): Promise<void> => {
  const { attempt, chunk } = args;
  await db.sequelize.transaction(async (transaction) => {
    const owned = await db.Document.findOne({
      attributes: ['id'],
      where: ownedBy(attempt),
      lock: true,
      transaction,
    });
    if (!owned) throw INGESTION_SUPERSEDED;
    const stored = await db.DocumentChunk.count({
      where: { documentId: attempt.docId, chunkIndex: chunk.chunkIndex },
      transaction,
    });
    if (stored > 0) return;
    await createChunk({ documentId: attempt.docId, chunk, transaction });
  });
};

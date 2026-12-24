import createDebug from 'debug';

import { db } from '../db';
import { DOCUMENT_FAILURES } from './documentFailures';
import { NO_ATTEMPT } from './documentIngestionAttempt';
import { emitIngestFailed } from './documentIngestionCore';
import { isIngestionQueued } from './documentIngestionQueue';
import { getConversionStallTimeoutMs } from './ingestionCallbackToken';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:documents');

type DocumentRow = InstanceType<(typeof db)['Document']>;

// Past this with no progress an ingest nothing will run again is abandoned.
const INGESTION_STALL_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

const getStallTimeoutMs = (): number => {
  const raw = process.env.INGESTION_STALL_TIMEOUT_MS;
  if (!raw) return INGESTION_STALL_DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : INGESTION_STALL_DEFAULT_TIMEOUT_MS;
};

const stalledAt = (doc: DocumentRow, timeoutMs: number): Date => {
  return new Date(new Date(doc.updatedAt).getTime() + timeoutMs);
};

/** When a document awaiting its converter's callback stops waiting. */
export const conversionDeadline = (doc: DocumentRow): Date => {
  return stalledAt(doc, getConversionStallTimeoutMs());
};

const hasPassed = (deadline: Date): boolean => {
  return deadline.getTime() <= Date.now();
};

/** A read that lost to a settler answers what it wrote; a delete leaves it be. */
const readAgain = async (doc: DocumentRow): Promise<void> => {
  try {
    await doc.reload();
  } catch (error) {
    if (await db.Document.count({ where: { id: doc.id } })) throw error;
  }
};

const fail = async (args: {
  doc: DocumentRow;
  where: Record<string, unknown>;
  error: StoredError;
}): Promise<boolean> => {
  const { doc, error } = args;
  const failed = await db.sequelize.transaction(async (transaction) => {
    const [updated] = await db.Document.update(
      { ...NO_ATTEMPT, status: 'failed', error },
      { where: { id: doc.id, ...args.where }, transaction }
    );
    if (updated === 0) return false;
    await emitIngestFailed({ docId: doc.id as number, error, transaction });
    return true;
  });
  if (!failed) {
    await readAgain(doc);
    return false;
  }
  await doc.reload();
  log('fail: document=%s code=%s', doc.publicId, error.code);
  return true;
};

/**
 * Fails a document whose converter did not call back by its deadline. The
 * compare-and-set on the attempt leaves a callback that landed first alone.
 */
export const failOverdueConversion = async (
  doc: DocumentRow
): Promise<boolean> => {
  if (!doc.conversionAttemptId) return false;
  if (!hasPassed(conversionDeadline(doc))) return false;
  return fail({
    doc,
    where: {
      status: 'processing',
      conversionAttemptId: doc.conversionAttemptId,
    },
    error: DOCUMENT_FAILURES.CONVERSION_TIMEOUT,
  });
};

/**
 * Settles, as a document is read, one whose ingest has stalled: `failed` with
 * `CONVERSION_TIMEOUT` while awaiting a callback, else with
 * `INGESTION_TIMEOUT` when the queue holds no item for it, as after a
 * `wait: true` request whose process stopped. Mutates `doc` in place and
 * returns whether it did; one another settler failed first is read again.
 */
export const recoverStaleDocument = async (
  doc: DocumentRow
): Promise<boolean> => {
  if (doc.status !== 'pending' && doc.status !== 'processing') return false;
  if (doc.conversionAttemptId) return failOverdueConversion(doc);
  if (!hasPassed(stalledAt(doc, getStallTimeoutMs()))) return false;
  if (await isIngestionQueued({ docId: doc.id as number })) return false;
  return fail({
    doc,
    where: {
      status: doc.status,
      ingestionAttemptId: doc.ingestionAttemptId,
      conversionAttemptId: null,
    },
    error: DOCUMENT_FAILURES.INGESTION_TIMEOUT,
  });
};

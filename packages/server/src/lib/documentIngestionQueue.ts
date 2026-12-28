import { readWorkAuthority } from './actorAuthority';
import { currentActorId } from './actorResolution';
import type { ChunkStrategy } from './chunking';
import type { Transaction } from './dbTransaction';
import type { IngestionAttempt } from './documentIngestionAttempt';
import type { ChunkConfigInput } from './documentIngestionCore';
import type { GenerationEndUser } from './generationAttribution';
import { isPlainObject } from './plainObject';
import {
  countItems,
  enqueue,
  type Queue,
  type QueueItem,
  wakeItems,
} from './queue';
import { openValue, sealValue } from './queuedSecrets';
import { storedAuthority, type WorkAuthority } from './workAuthority';

const LEASE_TTL_MS = 60_000;
const MAX_ATTEMPTS = 5;

/**
 * A document's ingests, one at a time: its thread is the document. An
 * interrupted one runs again and keeps what the document already holds: the
 * converter's answer and the chunks embedded.
 */
export const ingestionQueue = {
  name: 'document_ingestion',
  attempts: MAX_ATTEMPTS,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return LEASE_TTL_MS;
  },
} satisfies Queue;

/** What an ingest was asked for. */
export type IngestionInput = ChunkConfigInput & {
  docPath: string;
  endUser: GenerationEndUser;
  /** The ingest request's authority, which the converter runs under. */
  authority: WorkAuthority | null;
};

const optional = <T>(
  value: unknown,
  is: (value: unknown) => value is T
): T | undefined => {
  return is(value) ? value : undefined;
};

const isString = (value: unknown): value is string => {
  return typeof value === 'string';
};

const isNumber = (value: unknown): value is number => {
  return typeof value === 'number';
};

const isChunkStrategy = (value: unknown): value is ChunkStrategy => {
  return value === 'page' || value === 'whole' || value === 'size';
};

const parseInput = async (value: unknown): Promise<IngestionInput | null> => {
  if (!isPlainObject(value) || !isString(value.docPath)) return null;
  const { actorId } = value;
  return {
    docPath: value.docPath,
    chunkStrategy: optional(value.chunkStrategy, isChunkStrategy),
    chunkSize: optional(value.chunkSize, isNumber),
    chunkOverlap: optional(value.chunkOverlap, isNumber),
    endUser: {
      sessionId: optional(value.sessionId, isString),
      actorId: isString(actorId) ? await currentActorId(actorId) : undefined,
    },
    authority: await readWorkAuthority(openValue(value.authority)),
  };
};

export type IngestionTask = {
  attempt: IngestionAttempt;
  /** Null for a conversion already answered: the document holds the rest. */
  input: IngestionInput | null;
};

/** The item's task, or null for a payload that does not read. */
export const toIngestionTask = async (
  item: QueueItem
): Promise<IngestionTask | null> => {
  const { attemptId, input } = item.payload;
  const docId = Number(item.group);
  if (!isString(attemptId) || !Number.isInteger(docId)) return null;
  return { attempt: { docId, attemptId }, input: await parseInput(input) };
};

/**
 * What an item keeps once its request is spent: the converter was asked, whose
 * answer the document waits for, or the ingest failed.
 */
export const attemptOnly = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return { attemptId: payload.attemptId };
};

/** Enqueues the attempt; a no-op while its item is pending. */
export const enqueueIngestion = async (args: {
  attempt: IngestionAttempt;
  projectId: number;
  input: IngestionInput | null;
  transaction: Transaction;
}): Promise<void> => {
  const { attempt, input } = args;
  const document = String(attempt.docId);
  await enqueue({
    queue: ingestionQueue,
    group: document,
    thread: document,
    dedupeKey: attempt.attemptId,
    payload: {
      attemptId: attempt.attemptId,
      input: input && {
        docPath: input.docPath,
        chunkStrategy: input.chunkStrategy,
        chunkSize: input.chunkSize,
        chunkOverlap: input.chunkOverlap,
        sessionId: input.endUser.sessionId,
        actorId: input.endUser.actorId,
        // Sealed: it holds an IAM token's `tool_context` layer, which the
        // converter's call carries.
        authority: sealValue(
          await storedAuthority({
            authority: input.authority,
            projectId: args.projectId,
          })
        ),
      },
    },
    transaction: args.transaction,
  });
};

/** Makes due the document's parked ingest: what it waits for has changed. */
export const wakeIngestions = async (args: {
  docId: number;
  transaction?: Transaction;
}): Promise<void> => {
  await wakeItems({
    queue: ingestionQueue,
    group: String(args.docId),
    transaction: args.transaction,
  });
};

/** Whether the queue still answers for the document. */
export const isIngestionQueued = async (args: {
  docId: number;
}): Promise<boolean> => {
  const items = await countItems({
    queue: ingestionQueue,
    group: String(args.docId),
  });
  return items > 0;
};

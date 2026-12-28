/**
 * A conversation turn read back after its process stopped: what its generation
 * came to, and the reply a completed one never stored.
 */
import createDebug from 'debug';

import { db } from '../db';
import { storeResumedConversationTurn } from './conversationGeneration';
import { generationDeadlineMs } from './generationSegment';
import { sweepExpiredGenerations } from './generationSweep';
import {
  deriveTurnOutputText,
  loadGenerationWithTrace,
  readGenerationSteps,
} from './generationTurn';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:conversation-turn-recovery');

const POLL_MS = 1000;

/** Polls until `holds`, for as long as a generation may run. */
export const waitUntil = async (args: {
  holds: () => Promise<boolean>;
}): Promise<void> => {
  const deadline = Date.now() + generationDeadlineMs();
  while (!(await args.holds())) {
    if (Date.now() > deadline) {
      throw new Error('the turn in the way outlived its deadline');
    }
    await new Promise((resolve) => {
      setTimeout(resolve, POLL_MS);
    });
  }
};

/** How a turn's generation ended for good, or that it did not. */
export type RecordedTurn =
  /** Nothing ran to the end: the turn runs again. */
  | { state: 'interrupted' }
  /** It waits on a client's tool outputs. */
  | { state: 'paused' }
  | { state: 'failed'; error: StoredError }
  | { state: 'completed'; text: string };

const readStoredError = (
  value: Record<string, unknown> | null
): StoredError | null => {
  if (typeof value?.code !== 'string') return null;
  return { code: value.code, message: String(value.message ?? '') };
};

/** Failures of the process or its caller, not of the turn. */
const INTERRUPTIONS: ReadonlySet<string> = new Set([
  'GENERATION_INTERRUPTED',
  'GENERATION_ABORTED',
]);

/**
 * What the generation a turn recorded came to. One left running by a process
 * that died is waited for until its lease lapses, then failed.
 */
export const readRecordedTurn = async (
  generationId: string
): Promise<RecordedTurn> => {
  const statusOf = async (): Promise<string | null> => {
    const row = await db.Generation.findOne({
      where: { publicId: generationId },
      attributes: ['status'],
    });
    return row?.status ?? null;
  };
  await waitUntil({
    holds: async () => {
      if ((await statusOf()) !== 'running') return true;
      await sweepExpiredGenerations();
      return (await statusOf()) !== 'running';
    },
  });
  if ((await statusOf()) === null) return { state: 'interrupted' };
  const generation = await loadGenerationWithTrace({ generationId });
  log('readRecordedTurn: %s is %s', generationId, generation.status);
  if (generation.status === 'requires_action') return { state: 'paused' };
  if (generation.status === 'failed') {
    const error = readStoredError(generation.error);
    return error && !INTERRUPTIONS.has(error.code)
      ? { state: 'failed', error }
      : { state: 'interrupted' };
  }
  const steps = await readGenerationSteps(generation);
  // Its content was never kept: only another turn can say it.
  if (steps.length === 0) return { state: 'interrupted' };
  return { state: 'completed', text: deriveTurnOutputText(steps) ?? '' };
};

/**
 * Stores the reply of a turn whose process died between settling and storing
 * it, as its generating agent's; a reply already stored is kept, not repeated.
 */
export const storeRecordedReply = async (args: {
  generationId: string;
  text: string;
}): Promise<void> => {
  const { agentPublicId, trace } = await loadGenerationWithTrace(args);
  await storeResumedConversationTurn({
    agentId: agentPublicId,
    result: {
      id: args.generationId,
      traceId: trace?.publicId ?? '',
      status: 'completed',
      output: { model: '', content: args.text, finishReason: 'stop' },
    },
  });
};

/**
 * Stores the reply of a completed turn whose reply is still pending. False
 * when there is none to store: never pending, stored or deleted since, or its
 * content not kept.
 */
export const recoverPendingReply = async (args: {
  generationId: string;
}): Promise<boolean> => {
  const pending = await db.Generation.findOne({
    where: {
      publicId: args.generationId,
      status: 'completed',
      replyPending: true,
    },
    attributes: ['id'],
  });
  if (!pending) return false;
  const recorded = await readRecordedTurn(args.generationId);
  log('recoverPendingReply: %s is %s', args.generationId, recorded.state);
  if (recorded.state !== 'completed') return false;
  await storeRecordedReply({ ...args, text: recorded.text });
  return true;
};

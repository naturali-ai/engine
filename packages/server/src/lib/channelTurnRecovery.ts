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
import { releaseDeadMark } from './sessionBusy';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:channel-flow');

const POLL_MS = 1000;

/** How long a turn takes at most from marking its session to recording itself. */
const UNRECORDED_MS = 60_000;

const waitUntil = async (args: {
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

/**
 * Waits for the turn another starter runs in the session. The conversation's
 * own turns come one at a time, so a mark with no turn behind it is an API
 * caller's about to be recorded, or a dead worker's.
 */
export const waitForIdleSession = (sessionDbId: number): Promise<void> => {
  return waitUntil({
    holds: async () => {
      const session = await db.Session.findByPk(sessionDbId, {
        attributes: ['id', 'generatingAt'],
      });
      return (
        !session || releaseDeadMark({ session, olderThanMs: UNRECORDED_MS })
      );
    },
  });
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
 * it: what stores it writes its delivery too.
 */
export const storeRecordedReply = async (args: {
  generationId: string;
  agentId: string;
  text: string;
}): Promise<void> => {
  const { trace } = await loadGenerationWithTrace(args);
  await storeResumedConversationTurn({
    agentId: args.agentId,
    result: {
      id: args.generationId,
      traceId: trace?.publicId ?? '',
      status: 'completed',
      output: { model: '', content: args.text, finishReason: 'stop' },
    },
  });
};

/**
 * A conversation's turn read back for a repeat of the request that started it:
 * what that request answered, from what the turn stored.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { GenerationIds } from './agentGenerationTypes';
import { callerSignal } from './callerSignal';
import {
  conversationMessageIncludes,
  type ConversationMessageRow,
  mapMessage,
} from './conversationMessages';
import { recoverPendingReply } from './conversationTurnRecovery';
import { mapGeneratedTurn } from './generatedTurn';
import { followGenerationEvents } from './generationEventFeed';
import { getGenerationPendingState } from './generationPendingState';
import { readLatestPauseSeqs } from './generationProgress';
import { isPlainObject } from './plainObject';
import { isErrorCode } from './storedError';

const log = createDebug('naturali-engine:replayed-session-turn');

/** A turn settles just before it stores its reply: how long that is waited for. */
const REPLY_STORED_MS = 30_000;
const REPLY_POLL_MS = 200;

const contentUnavailable = (generationId: string) => {
  return new DomainError(
    'GENERATION_CONTENT_UNAVAILABLE',
    `Generation '${generationId}' answered this request already, and what it answered is no longer stored.`,
    { generation_id: generationId }
  );
};

const loadTurn = (generationId: string) => {
  return db.Generation.findOne({
    where: { publicId: generationId },
    attributes: ['id', 'status', 'error', 'completedAt', 'conversationId'],
    rejectOnEmpty: contentUnavailable(generationId),
  });
};

/**
 * The `seq` a repeat reads the turn's events after: past every pause already
 * answered, so the events end where the turn stands.
 */
const replayedTurnStart = async (args: {
  generationId: string;
}): Promise<number> => {
  const { id } = await loadTurn(args.generationId);
  const pauses = await readLatestPauseSeqs({ generationDbId: id, limit: 2 });
  const { status } = await loadTurn(args.generationId);
  return pauses[status === 'requires_action' ? 1 : 0] ?? 0;
};

/**
 * The reply a completed turn stored in its conversation. One its process did
 * not store in time died before storing it, and is stored from its record.
 */
const replayedTurnReply = async (args: { generationId: string }) => {
  const { generationId } = args;
  const { completedAt, conversationId } = await loadTurn(generationId);
  const deadline = Number(completedAt) + REPLY_STORED_MS;
  let recovered = false;
  for (;;) {
    const message: ConversationMessageRow | null =
      await db.ConversationMessage.findOne({
        where: { conversationId, generationPublicId: generationId },
        include: conversationMessageIncludes(),
      });
    if (message) {
      const mapped = await mapMessage(message);
      if (mapped.content === null) throw contentUnavailable(generationId);
      return { message: mapped, content: mapped.content };
    }
    if (Date.now() > deadline) {
      if (recovered || !(await recoverPendingReply(args))) {
        throw contentUnavailable(generationId);
      }
      recovered = true;
      continue;
    }
    await sleep(REPLY_POLL_MS, undefined, { signal: callerSignal() });
  }
};

/** What a repeat streams of a turn another request started. */
export type ReplayedTurn = {
  /** The `seq` its events are read after. */
  afterSeq: number;
  /** The whole answer, once the turn completed. */
  answer: () => Promise<string>;
};

export const replayedTurnStream = async (args: {
  generationId: string;
}): Promise<ReplayedTurn> => {
  log('replayedTurnStream: generationId=%s', args.generationId);
  return {
    afterSeq: await replayedTurnStart(args),
    answer: async () => {
      return (await replayedTurnReply(args)).content;
    },
  };
};

/** The client tool calls a paused turn waits on. */
const pendingToolCalls = async (generationId: string) => {
  const state = await getGenerationPendingState({ publicId: generationId });
  const calls: unknown = state?.pendingToolCalls;
  if (!Array.isArray(calls)) throw contentUnavailable(generationId);
  return calls.filter(isPlainObject).map((call) => {
    return {
      id: String(call.toolCallId),
      toolName: String(call.toolName),
      args: call.args,
    };
  });
};

/** The failure a turn recorded, as the request that ran it answered it. */
const recordedFailure = (
  ids: GenerationIds,
  stored: Record<string, unknown> | null
): DomainError => {
  const code = typeof stored?.code === 'string' ? stored.code : '';
  return new DomainError(
    isErrorCode(code) ? code : 'GENERATION_FAILED',
    typeof stored?.message === 'string' ? stored.message : 'Generation failed.',
    {
      ...(isPlainObject(stored?.meta) ? stored.meta : {}),
      generation_id: ids.generationId,
      trace_id: ids.traceId,
    }
  );
};

/** The turn once it ended or paused; one resumed meanwhile is waited for again. */
const settledTurn = async (generationId: string) => {
  const signal = callerSignal();
  for (;;) {
    const events = followGenerationEvents({
      generationId,
      afterSeq: await replayedTurnStart({ generationId }),
      includeContent: false,
      signal,
    });
    // Read to its end, which is the turn's.
    while (!(await events.next()).done);
    signal?.throwIfAborted();
    const generation = await loadTurn(generationId);
    if (generation.status !== 'running') return generation;
  }
};

/**
 * Waits for the turn to end or pause, and answers as the request that ran it
 * did; `model` is not stored, so the answer omits it.
 */
export const replayedTurnResult = async (ids: GenerationIds) => {
  const { generationId } = ids;
  log('replayedTurnResult: generationId=%s', generationId);
  const generation = await settledTurn(generationId);
  if (generation.status === 'failed') {
    throw recordedFailure(ids, generation.error);
  }
  if (generation.status === 'requires_action') {
    return mapGeneratedTurn({
      ...ids,
      status: 'requires_action',
      requiredAction: {
        type: 'submit_tool_outputs',
        toolCalls: await pendingToolCalls(generationId),
      },
    });
  }
  return mapGeneratedTurn({
    ...ids,
    status: 'completed',
    ...(await replayedTurnReply({ generationId })),
  });
};

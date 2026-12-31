import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { settleInbound } from './channelAnswers';
import { failureOf, type TurnFailure } from './channelFailure';
import { runOneshot, settleOneshot } from './channelOneshot';
import { turnQueue } from './channelQueueNames';
import { failTurn } from './channelTurnAnswer';
import {
  findPendingInbound,
  type InboundRow,
  type PlannedTurn,
  turnOf,
} from './channelTurnRecord';
import {
  runContinuation,
  runDialogueTurn,
  type TurnRun,
} from './channelTurnRun';
import {
  readRecordedTurn,
  recoverPendingReply,
} from './conversationTurnRecovery';
import type { Transaction } from './dbTransaction';
import { durationFromEnv } from './leases';
import { loggableError } from './loggableError';
import { enqueue, kickQueue, type QueueItem } from './queue';
import { INTERNAL_FAILURE, type StoredError } from './storedError';

const log = createDebug('naturali-engine:channel-flow');

const RETRY_BASE_MS = 2000;
/** How often a turn waiting on a client's tool outputs is looked at. */
const PAUSED_POLL_MS = 5000;

/** How long the contact waits on a client's tool outputs before reading a line. */
const pausedDeadlineMs = (): number => {
  return durationFromEnv({
    name: 'CHANNEL_PAUSED_TURN_TIMEOUT_MS',
    fallbackMs: 10 * 60 * 1000,
  });
};

/** Queues the turn of a routed message, in its conversation's order. */
export const enqueueTurn = async (args: {
  inboundId: number;
  /** Absent for a `oneshot`: it belongs to no conversation. */
  conversationId: number | null;
  transaction: Transaction;
}): Promise<void> => {
  const { conversationId, inboundId, transaction } = args;
  await enqueue({
    queue: turnQueue,
    payload: { inbound_id: inboundId },
    thread: conversationId === null ? undefined : `${conversationId}`,
    transaction,
  });
  transaction.afterCommit(() => {
    kickQueue({ queue: turnQueue });
  });
};

const inboundIdOf = (item: QueueItem): number => {
  return Number(item.payload.inbound_id);
};

const runTurn = (row: InboundRow): Promise<TurnRun> => {
  const turn = turnOf(row);
  if (!turn) throw new Error(`channel event ${row.id} holds no turn`);
  const conversation = row.channelConversation;
  if (turn.type === 'message' && turn.action === 'oneshot') {
    return runOneshot({ row, turn });
  }
  if (!conversation) throw new Error(`channel event ${row.id} has no dialogue`);
  return turn.type === 'message'
    ? runDialogueTurn({ row, turn, conversation })
    : runContinuation({ row, turn, conversation });
};

const oneshotOf = (row: InboundRow): PlannedTurn | null => {
  const turn = turnOf(row);
  return turn?.type === 'message' && turn.action === 'oneshot' ? turn : null;
};

/** A continuation whose credential left with its start: it cannot run again. */
const isSpent = (row: InboundRow): boolean => {
  const turn = turnOf(row);
  return turn?.type === 'continuation' && turn.sealed === null;
};

const SPENT: TurnFailure = {
  error: {
    code: 'GENERATION_INTERRUPTED',
    message:
      'The turn was interrupted, and the credential it ran with is not kept.',
  },
  reason: 'failed',
};

/**
 * What an earlier attempt's generation came to: nothing (`null`, so the turn
 * runs), a pause, or an end this writes the outcome of.
 */
const resumeRecorded = async (row: InboundRow): Promise<TurnRun | null> => {
  const generationId = row.generationPublicId;
  if (!generationId) return null;
  const recorded = await readRecordedTurn(generationId);
  switch (recorded.state) {
    case 'interrupted':
      if (!isSpent(row)) return null;
      await failTurn({ row, failure: SPENT });
      return 'settled';
    case 'paused':
      return 'paused';
    case 'failed':
      await failTurn({
        row,
        failure: { error: recorded.error, reason: 'failed' },
      });
      return 'settled';
    case 'completed': {
      const { text } = recorded;
      const turn = oneshotOf(row);
      if (turn) {
        await settleOneshot({ row, turn, generationId, text, citations: [] });
      } else if (!(await recoverPendingReply({ generationId }))) {
        // Deleted since it was stored, or its conversation is gone.
        await settleInbound({
          ids: [row.id as number],
          outcome: { status: 'unanswered', reason: 'no_reply' },
        });
      }
      return 'settled';
    }
  }
};

/** Looks at a paused turn again shortly, out of the conversation's order. */
const watchPaused = async (args: {
  row: InboundRow;
  until: number;
}): Promise<void> => {
  const availableAt = new Date(Date.now() + PAUSED_POLL_MS);
  await enqueue({
    queue: turnQueue,
    payload: { inbound_id: args.row.id, paused_until: args.until },
    availableAt,
    dedupeKey: `paused:${args.row.id}:${availableAt.getTime()}`,
  });
};

/**
 * The failure that ends a turn now, or `null` for one worth running again: the
 * process died or lost its database, or another starter took the session.
 */
const finalFailure = async (args: {
  row: InboundRow;
  error: unknown;
}): Promise<TurnFailure | null> => {
  const { error, row } = args;
  const latest = await db.ChannelInbound.findByPk(row.id as number, {
    attributes: ['generationPublicId'],
  });
  const generationId = latest?.generationPublicId;
  if (generationId && generationId !== row.generationPublicId) {
    // It ran, so what it did is not done twice: its own failure ends it.
    const recorded = await readRecordedTurn(generationId);
    return recorded.state === 'failed'
      ? { error: recorded.error, reason: 'failed' }
      : null;
  }
  const decided =
    error instanceof DomainError &&
    error.httpStatus < 500 &&
    error.code !== 'GENERATION_ALREADY_IN_PROGRESS';
  return decided ? failureOf(error) : null;
};

const attemptTurn = async (row: InboundRow): Promise<TurnRun> => {
  try {
    return (await resumeRecorded(row)) ?? (await runTurn(row));
  } catch (error) {
    const current = await findPendingInbound({ id: row.id as number });
    // Settled by the attempt, or erased with its channel or address.
    if (!current) return 'settled';
    const failure = await finalFailure({ row, error });
    if (!failure) {
      log(
        'attemptTurn: inbound=%d runs again %o',
        row.id,
        loggableError(error)
      );
      throw error;
    }
    await failTurn({ row: current, failure });
    return 'settled';
  }
};

/** Runs the turn of one message, or picks up where a dead worker left it. */
export const handleTurn = async (args: { item: QueueItem }): Promise<void> => {
  const row = await findPendingInbound({ id: inboundIdOf(args.item) });
  if (!row) return;
  log('handleTurn: inbound=%d attempt=%d', row.id, args.item.attempts);
  const run = await attemptTurn(row);
  if (run === 'paused') {
    const known = args.item.payload.paused_until;
    const until =
      typeof known === 'number' ? known : Date.now() + pausedDeadlineMs();
    if (Date.now() < until) return watchPaused({ row, until });
    return failTurn({
      row,
      failure: {
        error: {
          code: 'CHANNEL_TURN_UNANSWERED',
          message: 'The turn waited on tool outputs no client submitted.',
        },
        reason: 'failed',
      },
    });
  }
  // Nothing leaves the queue unsettled, whatever the run believes.
  if (await findPendingInbound({ id: row.id as number })) {
    throw new Error(`channel event ${row.id} ended its turn with no outcome`);
  }
};

/** The attempts are over: the contact reads the channel's error line. */
export const handleTurnFailed = async (args: {
  item: QueueItem;
  error: StoredError;
}): Promise<void> => {
  const row = await findPendingInbound({ id: inboundIdOf(args.item) });
  if (!row) return;
  await failTurn({
    row,
    failure: { error: args.error ?? INTERNAL_FAILURE, reason: 'failed' },
  });
};

export const turnRetryDelayMs = (args: { failures: number }): number => {
  return RETRY_BASE_MS * 4 ** (args.failures - 1);
};

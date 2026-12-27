/**
 * At-most-once session turns: one idempotency key starts one turn in its
 * session, and a repeat gets that turn. The claim itself is
 * `idempotencyClaim.ts`, written by the turn's generation record.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import type { GenerationIds } from './agentGenerationTypes';
import { callerSignal } from './callerSignal';
import {
  findClaimedGeneration,
  type GenerationIdempotency,
} from './generationIdempotency';
import { claimIdempotencyKey } from './idempotencyClaim';
import {
  type ReplayedTurn,
  replayedTurnResult,
  replayedTurnStream,
} from './replayedSessionTurn';
import {
  generateSessionResponse,
  type SessionTurnArgs,
  startSessionResponse,
} from './sessionOperations';
import { isSessionTurnClaimed } from './sessionTurnMark';
import { stableDigest } from './stableDigest';

const log = createDebug('naturali-engine:session-turn-claim');

/** How often a repeat looks for the turn its first attempt is about to record. */
const RECORDED_POLL_MS = 250;

/** A turn as the route receives it: optionally keyed, and starting no chain. */
type RequestedTurn = Omit<
  SessionTurnArgs,
  'idempotency' | 'initiatorGenerationId'
> & { idempotencyKey: string | undefined };

/**
 * What `start` answers, or the turn the key already started, whatever the
 * session's state since. A first attempt refused before it recorded a turn
 * leaves the key free, so the repeat waiting on it starts one.
 */
const claimSessionTurn = async <Started>(
  args: RequestedTurn,
  start: (
    turn: Omit<SessionTurnArgs, 'initiatorGenerationId'>
  ) => Promise<Started>
): Promise<{ created: Started } | { replayed: GenerationIds }> => {
  const { idempotencyKey, ...turn } = args;
  if (!idempotencyKey) return { created: await start(turn) };

  log('claimSessionTurn: session=%s key=%s', args.sessionId, idempotencyKey);
  const session = await db.Session.findOne({
    where: { publicId: args.sessionId, agentId: args.agentId },
    attributes: ['id'],
  });
  if (!session) throw notFound({ noun: 'Session', id: args.sessionId });

  // `stream` and `wait` say how the caller receives the turn, not what it is.
  const idempotency: GenerationIdempotency = {
    scope: 'session',
    key: idempotencyKey,
    digest: stableDigest({
      model: args.model,
      toolContext: args.toolContext,
      connectionNotice: args.connectionNotice,
    }),
  };
  for (;;) {
    try {
      return await claimIdempotencyKey({
        replay: () => {
          return findClaimedGeneration({
            within: { sessionId: session.id },
            idempotency,
          });
        },
        create: () => {
          return start({ ...turn, idempotency });
        },
      });
    } catch (error) {
      if (!isSessionTurnClaimed(error)) throw error;
      await sleep(RECORDED_POLL_MS, undefined, { signal: callerSignal() });
    }
  }
};

/** Leaves the session's turn to the queue, or answers the handle of the key's. */
export const startSessionTurn = async (
  args: RequestedTurn
): Promise<GenerationIds> => {
  const claimed = await claimSessionTurn(args, startSessionResponse);
  return 'replayed' in claimed ? claimed.replayed : claimed.created;
};

/** Runs the session's turn to its end, or names the one the key started. */
export const runSessionTurn = async (
  args: RequestedTurn
): Promise<GenerationIds & { replayed?: ReplayedTurn }> => {
  const claimed = await claimSessionTurn(args, generateSessionResponse);
  if ('replayed' in claimed) {
    const ids = claimed.replayed;
    return { ...ids, replayed: await replayedTurnStream(ids) };
  }
  return {
    generationId: claimed.created.generation_id,
    traceId: claimed.created.trace_id,
  };
};

/** The session's answer, waited for: this request's turn, or the key's. */
export const answerSessionTurn = async (args: RequestedTurn) => {
  const claimed = await claimSessionTurn(args, generateSessionResponse);
  return 'replayed' in claimed
    ? replayedTurnResult(claimed.replayed)
    : claimed.created;
};

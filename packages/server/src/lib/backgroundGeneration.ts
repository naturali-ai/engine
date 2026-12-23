/**
 * Generations no caller waits for: recorded and left to the queue in one
 * transaction, so an accepted one is started by some worker.
 */
import createDebug from 'debug';

import { prepareBackgroundGeneration } from './agentGeneration';
import type { GenerationResult } from './agentGenerationTypes';
import { outliveCaller } from './callerSignal';
import { runBackgroundTurn } from './generationBackgroundRun';
import type { RequestedGenerationArgs } from './generationIdempotency';
import { backgroundGenerations } from './generationQueue';
import { type HeldTurn, holdTurn } from './heldTurns';
import { kickQueue } from './queue';

const log = createDebug('naturali-engine:generation');

/** The handle a background generation hands back in place of a result. */
export type AcceptedGeneration = {
  id: string;
  traceId: string;
  status: 'accepted';
};

type StartedTurn = {
  accepted: AcceptedGeneration;
  refused?: GenerationResult;
};

const leaveToQueue = (held: HeldTurn): void => {
  // Held after the kick, whose claim is still to reach the database.
  if (kickQueue({ queue: backgroundGenerations })) holdTurn(held);
  else held.onLeft?.();
};

/**
 * Starts a turn and answers once it is admitted and recorded, so the handle is
 * pollable at once; `refused` is the result of one its depth or chain limit
 * ended. A failure past the record is stated on the generation. It outlives its
 * caller from the claim on.
 */
export const startTurn = (
  args: RequestedGenerationArgs & { onLeft?: () => void }
): Promise<StartedTurn> => {
  const { onLeft, ...request } = args;
  return outliveCaller(async (): Promise<StartedTurn> => {
    const prep = await prepareBackgroundGeneration(request);
    if (prep.kind === 'replay') return { accepted: prep.replayed };
    if (prep.kind === 'short_circuit') {
      const { id, traceId } = prep.result;
      return {
        accepted: { id, traceId, status: 'accepted' },
        refused: prep.result,
      };
    }
    const { ctx, queued, traceId } = prep;
    log('startTurn: generationId=%s queued=%s', ctx.generationId, queued);
    const held: HeldTurn = {
      turn: { ...prep, agentId: request.agentId },
      abortSignal: request.abortSignal,
      onLeft,
    };
    if (queued) leaveToQueue(held);
    else void runBackgroundTurn(held);
    return { accepted: { id: ctx.generationId, traceId, status: 'accepted' } };
  });
};

export const startGeneration = async (
  args: RequestedGenerationArgs
): Promise<AcceptedGeneration> => {
  return (await startTurn(args)).accepted;
};

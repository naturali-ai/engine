/**
 * Generations no caller waits for: recorded and left to the queue in one
 * transaction, so an accepted one is started by some worker.
 */
import createDebug from 'debug';

import { prepareBackgroundGeneration } from './agentGeneration';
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

const leaveToQueue = (held: HeldTurn): void => {
  // Held after the kick, whose claim is still to reach the database.
  if (kickQueue({ queue: backgroundGenerations })) holdTurn(held);
  else held.onLeft?.();
};

/**
 * Starts a generation and answers once it is admitted and recorded, so the
 * handle is pollable at once; one its depth or chain limit refused settled
 * already. A failure past the record is stated on the generation. It outlives
 * its caller from the claim on.
 */
export const startGeneration = (
  args: RequestedGenerationArgs & { onLeft?: () => void }
): Promise<AcceptedGeneration> => {
  const { onLeft, ...request } = args;
  return outliveCaller(async (): Promise<AcceptedGeneration> => {
    const prep = await prepareBackgroundGeneration(request);
    if (prep.kind === 'replay') return prep.replayed;
    if (prep.kind === 'short_circuit') {
      const { id, traceId } = prep.result;
      return { id, traceId, status: 'accepted' };
    }
    const { ctx, queued, traceId } = prep;
    log('startGeneration: generationId=%s queued=%s', ctx.generationId, queued);
    const held: HeldTurn = {
      turn: { ...prep, agentId: request.agentId },
      abortSignal: request.abortSignal,
      onLeft,
    };
    if (queued) leaveToQueue(held);
    else void runBackgroundTurn(held);
    return { id: ctx.generationId, traceId, status: 'accepted' };
  });
};

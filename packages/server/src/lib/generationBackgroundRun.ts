import createDebug from 'debug';

import { storeResumedConversationTurn } from './conversationGeneration';
import { runRecordedTurn } from './generationDispatch';
import type { HeldTurn } from './heldTurns';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:generation');

/**
 * Runs a recorded turn nobody waits on and stores its reply in the
 * conversation it answers, if any. Never throws: its generation states the
 * failure.
 */
export const runBackgroundTurn = async (args: HeldTurn): Promise<void> => {
  const { onLeft, turn } = args;
  try {
    const result = await runRecordedTurn({
      turn,
      abortSignal: args.abortSignal,
    });
    if (result instanceof ReadableStream) return;
    await storeResumedConversationTurn({ result, agentId: turn.agentId });
  } catch (error) {
    log(
      'runBackgroundTurn: generationId=%s ended %o',
      turn.ctx.generationId,
      loggableError(error)
    );
  } finally {
    onLeft?.();
  }
};

import type { GenerationIds } from './agentGenerationTypes';
import { startTurn } from './backgroundGeneration';
import {
  type ConversationTurnArgs,
  conversationTurnOf,
} from './conversationGeneration';

/**
 * Starts the turn that answers the conversation on the queue, which stores its
 * reply. One refused by its depth or chain limit is `refused`: it settled at
 * once, and its reply is stored here.
 */
export const startConversationMessage = async (
  args: ConversationTurnArgs & { onLeft?: () => void }
): Promise<GenerationIds & { refused: boolean }> => {
  const { request, store } = await conversationTurnOf(args);
  const { accepted, refused } = await startTurn({
    ...request,
    initiatorGenerationId: request.initiatorGenerationId,
    onLeft: args.onLeft,
  });
  const ids = { generationId: accepted.id, traceId: accepted.traceId };
  if (refused) await store({ ...ids, output: refused.output });
  return { ...ids, refused: refused !== undefined };
};

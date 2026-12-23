import type { GenerationIds } from './agentGenerationTypes';
import { startGeneration } from './backgroundGeneration';
import {
  type ConversationTurnArgs,
  conversationTurnOf,
} from './conversationGeneration';

/** A turn a request starts, which continues no chain: no limit refuses it. */
export type StartedConversationTurn = Omit<
  ConversationTurnArgs,
  'initiatorGenerationId'
>;

/**
 * Starts the turn that answers the conversation on the queue, which stores its
 * reply.
 */
export const startConversationMessage = async (
  args: StartedConversationTurn & { onLeft?: () => void }
): Promise<GenerationIds> => {
  const { request } = await conversationTurnOf(args);
  const { id, traceId } = await startGeneration({
    ...request,
    initiatorGenerationId: null,
    onLeft: args.onLeft,
  });
  return { generationId: id, traceId };
};

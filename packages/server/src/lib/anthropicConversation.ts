/** What an Anthropic model takes back of a conversation, by provider. */
import { anthropicModelCapabilities } from '@ai-sdk/anthropic';
import type { AiProviderSlug } from '@naturali/engine-postgresdb';

import { bedrockModelCaches } from './promptCaching';

type ServedModel = { provider: AiProviderSlug; vendorModel: string };

/**
 * Whether a finished turn's reasoning may be sent again under the prompt it was
 * issued under. Anthropic only: OpenAI replays a stored item by id, which
 * expires, and the rest neither bind reasoning nor cache by explicit mark.
 */
export const replaysReasoning = (args: ServedModel): boolean => {
  if (args.provider === 'anthropic') return true;
  return (
    args.provider === 'bedrock' &&
    args.vendorModel.includes('anthropic.claude-') &&
    bedrockModelCaches({ modelId: args.vendorModel })
  );
};

/** The SDK's catalog lists it; Anthropic's documentation does not. */
const UNDOCUMENTED = 'claude-sonnet-5';

/**
 * Whether the model takes a system message inside the conversation. Bedrock is
 * reached through Converse, which has no such message for any model.
 */
export const takesSystemInConversation = (args: ServedModel): boolean => {
  if (args.provider !== 'anthropic' || args.vendorModel === UNDOCUMENTED) {
    return false;
  }
  const { midConversationSystemMessages } =
    anthropicModelCapabilities(args.vendorModel)?.endpoints.messages
      .providerOptions ?? {};
  return midConversationSystemMessages?.support === true;
};

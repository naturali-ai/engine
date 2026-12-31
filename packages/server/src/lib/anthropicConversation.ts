/** What an Anthropic model takes back of a conversation, by provider. */
import type { AiProviderSlug } from '@naturali/engine-postgresdb';

import { profileServedModel } from './bedrockInferenceProfiles';
import { bedrockModelCaches } from './promptCaching';

type ServedModel = { provider: AiProviderSlug; vendorModel: string };

/**
 * The model a vendor id serves: a Bedrock application inference profile
 * answers the foundation model it was read to serve, once read.
 */
export const servedModelId = (args: ServedModel): string => {
  if (args.provider !== 'bedrock') return args.vendorModel;
  return profileServedModel(args.vendorModel) ?? args.vendorModel;
};

/** Whether the vendor serves an Anthropic model, under Anthropic's rules. */
export const servesClaude = (args: ServedModel): boolean => {
  if (args.provider === 'anthropic') return true;
  return (
    args.provider === 'bedrock' &&
    servedModelId(args).includes('anthropic.claude-')
  );
};

/**
 * Whether a finished turn's reasoning may be sent again under the prompt it was
 * issued under. Anthropic only: OpenAI replays a stored item by id, which
 * expires, and the rest neither bind reasoning nor cache by explicit mark.
 */
export const replaysReasoning = (args: ServedModel): boolean => {
  if (args.provider === 'anthropic') return true;
  return (
    servesClaude(args) && bedrockModelCaches({ modelId: servedModelId(args) })
  );
};

import type { JSONSchema7, LanguageModel } from 'ai';
import { generateText } from 'ai';
import createDebug from 'debug';

import { resolveCompletionModel } from './completionModel';
import {
  jsonReplyOutput,
  jsonReplyText,
  refusesJsonSchema,
} from './jsonReplyOutput';
import { meterCompletion, routedMaxRetries } from './modelRoutes';
import { quotaBreachError } from './quotaEnforcement';
import { checkGenerationQuota } from './quotaGates';

const log = createDebug('naturali-engine:memory-extraction');

/** The reply shape the extraction prompt asks for, sent as structured output. */
const MEMORY_FACTS_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: { facts: { type: 'array', items: { type: 'string' } } },
  required: ['facts'],
  additionalProperties: false,
};

const completeFacts = (args: {
  model: LanguageModel;
  prompt: string;
  schema: JSONSchema7 | null;
}) => {
  return generateText({
    model: args.model,
    prompt: args.prompt,
    output: jsonReplyOutput({ name: 'memory_facts', schema: args.schema }),
    temperature: 0,
    // A routed model owns every attempt itself (see `routedMaxRetries`).
    maxRetries: routedMaxRetries(args.model),
  });
};

/**
 * Asks for the facts under their schema, and from the prompt alone when the
 * model refuses a schema: the prompt states the shape and the parse is lenient,
 * so such a model still extracts.
 */
const requestFacts = async (args: { model: LanguageModel; prompt: string }) => {
  try {
    return await completeFacts({ ...args, schema: MEMORY_FACTS_SCHEMA });
  } catch (error) {
    if (!refusesJsonSchema(error)) throw error;
    log('requestFacts: the model refuses a JSON schema, asking without one');
    return completeFacts({ ...args, schema: null });
  }
};

/**
 * Runs the fact-extraction completion as a structured-output completion — no tools,
 * no knowledge injection — so the extraction prompt cannot trigger agent side
 * effects.
 *
 * Provider/model resolution (including the project-scope check for
 * `aiProviderId` overrides) is shared via `resolveCompletionModel`.
 *
 * Kept in its own module so tests can replace the LLM boundary with
 * `jest.spyOn` while the orchestration in `memoryExtraction.ts` runs for real.
 */
export const runExtractionCompletion = async (args: {
  agentId: string;
  projectIds?: number[];
  prompt: string;
  aiProviderId?: string;
  model?: string;
}): Promise<string> => {
  const resolved = await resolveCompletionModel({
    agentId: args.agentId,
    projectIds: args.projectIds,
    aiProviderId: args.aiProviderId,
    model: args.model,
  });
  const breach = await checkGenerationQuota({
    agentId: args.agentId,
    projectIds: args.projectIds,
  });
  if (breach) throw quotaBreachError(breach);

  log(
    'runExtractionCompletion: agentId=%s model=%s',
    args.agentId,
    resolved.modelName
  );

  const result = await requestFacts({
    model: resolved.model,
    prompt: args.prompt,
  });

  // Extraction is a real provider call, so it meters like any other — against
  // the target that actually served when it ran through a route.
  meterCompletion({
    model: resolved.model,
    fallback: resolved.attribution,
    source: 'memory_extraction',
    projectId: resolved.projectId,
    agentId: resolved.agentDbId,
    usage: result.usage,
  });

  return jsonReplyText(result);
};

/**
 * The `LanguageModel` an agent's generation runs on: its own model route → its
 * pinned provider → the project default route.
 *
 * A fresh turn and a resumed one share the chain and differ in how they
 * report failure: the fresh path throws `AI_PROVIDER_NOT_FOUND`, the resumed
 * path reports the generation unrecoverable.
 *
 * Separate from `agentModel.ts` because `modelRoutes` reaches `buildModel`
 * through `modelRouteResolution`, so hosting the chain there would close a cycle.
 */
import type { LanguageModel } from 'ai';
import {
  assertModelOfferedByProvider,
  resolveAiProviderSecret,
} from 'src/lib/aiProviders';

import { DomainError } from '../errors';
import { ownerProjectId, type TypedAgent } from './agentGenerationTypes';
import type { CallSubject } from './callSubject';
import { readInputModalities } from './inputModalities';
import { assertModelAcceptsInput } from './inputModalityGate';
import { buildPricedModel } from './modelPricingGate';
import {
  buildRoutedModel,
  resolveConsumerModelRoute,
  ROUTED_PROVIDER_LABEL,
} from './modelRoutes';

/**
 * Why no model could be resolved, for a caller that reports rather than throws.
 *
 * - `no_binding` — the agent has neither a route nor a pinned provider. The
 *   write-time guards make this unreachable through any write path.
 * - `provider_unresolvable` — the pinned provider row is gone (a delete racing
 *   the agent load), or it belongs to another project, which the write-time
 *   guards refuse but a row stored before them can still hold.
 */
export type AgentModelResolutionFailure =
  'no_binding' | 'provider_unresolvable';

export type AgentModelResolution =
  | { model: LanguageModel; provider: string; failure?: undefined }
  | {
      model?: undefined;
      provider?: undefined;
      failure: AgentModelResolutionFailure;
    };

/** `subject` is the turn's own: its spend is checked against it. */
export const resolveAgentModel = async (args: {
  typedAgent: TypedAgent;
  subject: CallSubject;
}): Promise<AgentModelResolution> => {
  const { typedAgent, subject } = args;
  // `resolveConsumerModelRoute` returns null as soon as a pin is present, so a
  // project-wide default can never override a deliberate binding.
  const route = await resolveConsumerModelRoute({
    projectId: ownerProjectId(typedAgent),
    modelRouteId: typedAgent.modelRoute?.publicId,
    aiProviderId: typedAgent.aiProvider?.publicId,
  });
  if (route) {
    return {
      model: await buildRoutedModel({
        route,
        projectId: ownerProjectId(typedAgent),
        subject,
      }),
      provider: ROUTED_PROVIDER_LABEL,
    };
  }

  // The write-time guards guarantee a pinned provider once neither a route nor a
  // project default resolves; this only fires if a row violates them (never
  // reachable through a write path).
  /* istanbul ignore next */
  if (!typedAgent.aiProvider) return { failure: 'no_binding' };

  const resolved = await resolveAiProviderSecret({
    aiProviderId: typedAgent.aiProvider.publicId,
    projectId: ownerProjectId(typedAgent),
    reach: 'shares',
  });

  if (!resolved) return { failure: 'provider_unresolvable' };

  return {
    model: await buildPricedModel({
      subject,
      aiProvider: resolved,
      model: typedAgent.model ?? resolved.defaultModel,
    }),
    provider: resolved.provider,
  };
};

/**
 * A turn's `model` replaces the model of the agent's pinned provider, the one
 * binding that names a model of its own: a route's targets each name theirs.
 * Refused before the turn is recorded, so a background turn never accepts it.
 */
export const assertModelOverride = async (args: {
  typedAgent: TypedAgent;
  model: string | undefined;
}): Promise<void> => {
  if (args.model === undefined) return;
  const pinned = args.typedAgent.aiProvider?.publicId;
  if (!pinned) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'model requires an agent that pins an ai_provider_id; this agent runs on a model route, whose targets name their own models.'
    );
  }
  await assertModelOfferedByProvider({
    projectId: ownerProjectId(args.typedAgent),
    aiProviderId: pinned,
    model: args.model,
  });
};

/**
 * A fresh generation cannot proceed without a model, so this path turns
 * {@link resolveAgentModel}'s reported failure into the `AI_PROVIDER_NOT_FOUND`
 * the API answers with. (The resumed path reports it as an unrecoverable
 * pending generation instead — the one thing the two chains never shared.)
 */
export const resolveGenerationModel = async (args: {
  agentId: string;
  typedAgent: TypedAgent;
  /** The turn's input, refused here when the model declares it cannot read it. */
  messages: Array<{ role: string; content: unknown }>;
  /** The request's `model`, already applied to `typedAgent`. */
  modelOverride: string | undefined;
  subject: CallSubject;
}): Promise<{ model: LanguageModel }> => {
  await assertModelOverride({
    typedAgent: args.typedAgent,
    model: args.modelOverride,
  });
  const resolution = await resolveAgentModel(args);

  /* istanbul ignore next -- see the failure docs on resolveAgentModel */
  if (resolution.failure) {
    throw new DomainError(
      'AI_PROVIDER_NOT_FOUND',
      resolution.failure === 'no_binding'
        ? `Agent '${args.agentId}' has neither an AI provider nor a model route.`
        : `AI provider for agent '${args.agentId}' could not be resolved.`
    );
  }

  assertModelAcceptsInput({
    model: resolution.model,
    required: readInputModalities(args.messages),
  });
  return { model: resolution.model };
};

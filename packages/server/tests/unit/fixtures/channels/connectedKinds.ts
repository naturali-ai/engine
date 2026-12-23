import { DomainError } from 'src/errors';

import { authenticatedTestClient } from '../../testClient';
import { setupProjectWithUsers, testGrant } from '../bootstrap';
import { secretSentinel } from '../secretSentinel';
import { providerAnswer, registerFixtureKinds } from './fixtureKinds';
import type { ProviderCall } from './providerPayload';

export type ProviderRequest = { method: string; payload: object };

/**
 * Connects the Slack and Telegram fixtures to this file's server, in front of
 * providers that answer as documented. A bot's token names its account: Slack's
 * `<team>*secret*`, Telegram's `<bot id>:<secret>`.
 */
export const connectFixtureKinds = () => {
  const requests: ProviderRequest[] = [];
  const refusals = new Map<string, () => Error>();

  const call: ProviderCall = async ({ method, token, payload }) => {
    requests.push({ method, payload });
    const refusal = refusals.get(method);
    if (refusal) throw refusal();
    return providerAnswer({ method, token });
  };

  return {
    requests,
    /** The provider, for a kind a test registers itself. */
    call,
    /** Makes the provider refuse a method until `allow`. */
    refuse: (
      method: string,
      refusal: () => Error = () => {
        return new DomainError(
          'VALIDATION_FAILED',
          `The provider refused '${method}'.`
        );
      }
    ) => {
      refusals.set(method, refusal);
    },
    refusalOf: (method: string): Error | undefined => {
      return refusals.get(method)?.();
    },
    allow: (method: string) => {
      refusals.delete(method);
    },
    disconnect: registerFixtureKinds(call),
  };
};

export const TELEGRAM_SECRET = secretSentinel({ label: 'telegram' });

/** A project with an agent, and what a channel test writes in it. */
export const setupChannelProject = async (args: {
  prefix: string;
  policyActions: string[];
}) => {
  const setup = await setupProjectWithUsers({
    prefix: args.prefix,
    policyActions: args.policyActions,
    createOtherProject: true,
  });
  const { adminToken, projectId } = setup;
  const admin = authenticatedTestClient(adminToken);
  const post = async (
    path: string,
    body: Record<string, unknown>
  ): Promise<string> => {
    const res = await admin.post(path).send(body);
    if (res.status !== 201) {
      throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return res.body.id as string;
  };

  const aiProviderId = await post('/api/v1/ai-providers', {
    project_id: projectId,
    name: `${args.prefix}-provider`,
    provider: 'ollama',
    default_model: 'llama3.2',
  });
  const toolId = await post('/api/v1/tools', {
    project_id: projectId,
    name: `${args.prefix}-tool`,
    type: 'builtin',
    description: 'Lists tools',
    actions: ['list-tools'],
  });

  let sequence = 0;
  const createAgent = (body: Record<string, unknown> = {}) => {
    sequence += 1;
    return post('/api/v1/agents', {
      project_id: projectId,
      ai_provider_id: aiProviderId,
      name: `${args.prefix}-agent-${sequence}`,
      ...body,
    });
  };

  /** An agent that runs as itself, as a channel's agent with tools must. */
  const createActingAgent = async () => {
    return createAgent({
      run_as: 'agent',
      policy_ids: await testGrant({ token: adminToken }),
      tool_bindings: [{ tool_id: toolId }],
    });
  };

  const createTelegramChannel = (args: {
    agentId: string;
    body?: Record<string, unknown>;
  }) => {
    sequence += 1;
    return post('/api/v1/channels', {
      project_id: projectId,
      kind: 'telegram',
      credentials: { bot_token: `${1000 + sequence}:${TELEGRAM_SECRET}` },
      default: { action: 'agent', agent_id: args.agentId },
      ...args.body,
    });
  };

  return {
    ...setup,
    noPermToken: setup.noPermToken ?? '',
    otherProjectId: setup.otherProjectId ?? '',
    admin,
    post,
    toolId,
    createAgent,
    createActingAgent,
    createTelegramChannel,
  };
};

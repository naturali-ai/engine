import { DomainError } from 'src/errors';
import { registerChannelKind } from 'src/lib/channelRegistry';

import { authenticatedTestClient } from '../../testClient';
import { setupProjectWithUsers, testGrant } from '../bootstrap';
import { secretSentinel } from '../secretSentinel';
import type { ProviderCall } from './providerPayload';
import { slackChannel } from './slackChannel';
import { telegramChannel } from './telegramChannel';

export const SLACK_SIGNING_SECRET = 'slack-signing-secret';

export type ProviderRequest = { method: string; payload: object };

/**
 * Connects the Slack and Telegram fixtures to this file's server, in front of
 * providers that answer as documented. A bot's token names its account: Slack's
 * `<team>*secret*`, Telegram's `<bot id>:<secret>`.
 */
export const connectFixtureKinds = () => {
  const requests: ProviderRequest[] = [];
  const refused = new Set<string>();

  const answers: Record<string, (token: string) => Record<string, unknown>> = {
    'auth.test': (token) => {
      return { ok: true, team_id: token.split('*')[0], user_id: 'UBOT' };
    },
    getMe: (token) => {
      const id = token.split(':')[0];
      return {
        ok: true,
        result: {
          id: Number(id),
          username: `bot${id}`,
          can_join_groups: !token.includes('nogroups'),
        },
      };
    },
  };

  const call: ProviderCall = async ({ method, token, payload }) => {
    requests.push({ method, payload });
    if (refused.has(method)) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `The provider refused '${method}'.`
      );
    }
    return answers[method]?.(token) ?? { ok: true, result: true };
  };

  const disconnect = [
    registerChannelKind(
      slackChannel({ call, signingSecret: SLACK_SIGNING_SECRET })
    ),
    registerChannelKind(
      telegramChannel({
        call,
        webhookKey: 'telegram-webhook-key',
        webhookUrl: 'https://example.com/hooks',
      })
    ),
  ];

  return {
    requests,
    /** Makes the provider refuse a method until `allow`. */
    refuse: (method: string) => {
      refused.add(method);
    },
    allow: (method: string) => {
      refused.delete(method);
    },
    disconnect: () => {
      for (const remove of disconnect) remove();
    },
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

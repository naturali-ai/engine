import { db } from 'src/db';
import { connectedChannel } from 'src/lib/channelRecords';

import { testClient } from '../../testClient';
import { setupChannelProject } from './connectedKinds';
import type { ApiAnswer, ApiRequest } from './providerPayload';
import { startProviderServer } from './providerServer';
import { xSignature } from './xDriver';
import { fakeX, xApi, xCredentials } from './xProvider';

/** Whether a webhook's URL answers X's challenge as X expects. */
const checkWebhookUrl = async (url: string): Promise<boolean> => {
  const { pathname } = new URL(url);
  const answer = await testClient.get(`${pathname}?crc_token=challenge`);
  const row = await db.Channel.findOne({
    where: { publicId: pathname.split('/').at(-1) },
    rejectOnEmpty: true,
  });
  const signed = xSignature({ botId: row.routingKey, body: 'challenge' });
  return (
    answer.body.response_token === signed &&
    String(answer.headers['content-type']).startsWith('application/json')
  );
};

/** The stored channel, its credentials decrypted. */
export const storedX = async (channelId: string) => {
  const row = await db.Channel.findOne({
    where: { publicId: channelId },
    rejectOnEmpty: true,
  });
  const { config, credentials } = connectedChannel(row);
  return {
    dbId: row.id as number,
    config,
    credentials,
    row: JSON.stringify(row.toJSON()),
  };
};

/**
 * X behind a server of this file's own, and a project to connect bots in.
 * `refusals` makes X refuse a method as told, `hanging` never answer it.
 */
export const startX = async (args: { prefix: string }) => {
  const refusals = new Map<
    string,
    ApiAnswer | ((request: ApiRequest) => ApiAnswer)
  >();
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  const hanging = new Set<string>();
  const checks: boolean[] = [];
  const provider = await startProviderServer({
    hangs: ({ method }) => {
      return hanging.has(method);
    },
    answer: (request) => {
      const refusal = refusals.get(xApi.methodOf(request));
      return typeof refusal === 'function' ? refusal(request) : refusal;
    },
  });
  const project = await setupChannelProject({
    prefix: args.prefix,
    policyActions: ['channels:*'],
  });
  let account = 5_000_000;

  fakeX.onWebhook(async (url) => {
    checks.push(await checkWebhookUrl(url));
  });

  const nextBot = (): string => {
    account += 1;
    return String(account);
  };

  const connect = (body: Record<string, unknown>) => {
    return project.admin.post('/api/v1/channels').send({
      project_id: project.projectId,
      kind: 'x',
      default: { action: 'silence' },
      ...body,
    });
  };

  return {
    project,
    provider,
    checks,
    refusals,
    hanging,
    nextBot,
    connect,
    /** A connected bot's channel. */
    connected: async (body: Record<string, unknown> = {}) => {
      const botId = nextBot();
      const created = await connect({
        credentials: xCredentials(botId),
        ...body,
      });
      if (created.status !== 201) {
        throw new Error(JSON.stringify(created.body));
      }
      return { botId, channelId: created.body.id as string };
    },
    methods: () => {
      return provider.requests.map(({ method }) => {
        return method;
      });
    },
    stored: storedX,
    reset: () => {
      provider.requests.length = 0;
      checks.length = 0;
      refusals.clear();
      hanging.clear();
      fakeX.webhooks.clear();
      fakeX.subscriptions.clear();
    },
    stop: async () => {
      delete process.env.CHANNEL_WORKER_DISABLED;
      fakeX.onWebhook(null);
      await provider.close();
    },
  };
};

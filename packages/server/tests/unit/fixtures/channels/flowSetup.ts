import {
  startChannelSocketWorker,
  stopChannelSocketWorker,
} from 'src/lib/channelSocketWorker';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { pollUntil } from '../poll';
import { startStubChatProvider, stubCompletion } from '../stubChatProvider';
import { postsOf, tell } from './channelFlow';
import { connectFixtureKinds, setupChannelProject } from './connectedKinds';
import { startDiscordServer } from './discordServer';
import type { KindDriver, PersonMessage, ProviderServers } from './kindDrivers';
import type { ApiAnswer, ApiRequest } from './providerPayload';
import { startProviderServer } from './providerServer';

export type ModelRequest = {
  messages: Array<{ role: string; content: unknown }>;
};

type Answer = (args: {
  text: string;
  request: ModelRequest;
}) => Promise<Record<string, unknown>> | Record<string, unknown>;

/** What the turn answers: its last user message, less the author the engine names. */
const lastUserText = (request: ModelRequest): string => {
  const users = request.messages.filter(({ role }) => {
    return role === 'user';
  });
  const content = users.at(-1)?.content;
  return typeof content === 'string'
    ? content.replace(/^\[[^\]]+\]: /, '')
    : '';
};

/** What a provider's own API answers in place of its default. */
type ApiAnswerer = (request: ApiRequest) => ApiAnswer | 'none' | undefined;

/** The provider of the kinds that call an API of their own. */
const startApis = async (kinds: ReturnType<typeof connectFixtureKinds>) => {
  const byDefault: ApiAnswerer = () => {
    return undefined;
  };
  let answer = byDefault;
  const { apiRequests, close } = await startProviderServer({
    requests: kinds.requests,
    refusalOf: kinds.refusalOf,
    answer: (request) => {
      return answer(request);
    },
  });
  return {
    apiRequests,
    close,
    answerWith: (next: ApiAnswerer) => {
      answer = next;
    },
    reset: () => {
      answer = byDefault;
      apiRequests.length = 0;
    },
  };
};

const echo: Answer = ({ text }) => {
  return stubCompletion({ content: `You said: ${text}` });
};

/** Connects a channel of a driver's kind, each on a provider account of its own. */
const channelConnector = (args: {
  project: Awaited<ReturnType<typeof setupChannelProject>>;
  createModelAgent: (body?: Record<string, unknown>) => Promise<string>;
  servers: ProviderServers;
}) => {
  const { createModelAgent, project, servers } = args;
  let account = 7000;
  let messageId = 100;
  return async (connection: {
    driver: KindDriver;
    default?: Record<string, unknown>;
    agent?: Record<string, unknown>;
    body?: Record<string, unknown>;
  }) => {
    const { driver } = connection;
    account += 1;
    const own = account;
    const agentId = await createModelAgent(connection.agent);
    const channelId = await project.post('/api/v1/channels', {
      project_id: project.projectId,
      kind: driver.kind,
      config: driver.config?.(own),
      credentials: driver.credentials(own),
      default: { action: 'agent', agent_id: agentId, ...connection.default },
      ...connection.body,
    });
    const write = async (
      message: Partial<PersonMessage> & { text: string }
    ) => {
      messageId += 1;
      return tell({
        driver,
        servers,
        message: {
          account: own,
          channelId,
          person: 42,
          id: messageId,
          ...message,
        },
      });
    };
    return { account: own, agentId, channelId, write };
  };
};

const startWorkers = (args: { opensSockets: boolean }): void => {
  startQueueWorker();
  if (args.opensSockets) startChannelSocketWorker();
};

const stopWorkers = async (): Promise<void> => {
  await stopChannelSocketWorker({ timeoutMs: 1000 });
  await stopQueueWorker({ timeoutMs: 1000 });
};

/** The channel events the process announces, until stopped. */
const hearChannelEvents = () => {
  const events: NaturaliEngineEvent[] = [];
  const hear = (event: NaturaliEngineEvent) => {
    if (event.resourceType === 'channel') events.push(event);
  };
  const eventsOf = (type: string) => {
    return events.filter((event) => {
      return event.type === type;
    });
  };
  eventBus.on('naturali-engine:event', hear);

  return {
    eventsOf,
    /** The first event of a type. It is heard after the commit it reports. */
    eventOf: async (type: string) => {
      const [event] = await pollUntil({
        read: () => {
          return eventsOf(type);
        },
        done: (found) => {
          return found.length > 0;
        },
      });
      return event;
    },
    reset: () => {
      events.length = 0;
    },
    stop: () => {
      eventBus.off('naturali-engine:event', hear);
    },
  };
};

/**
 * The shared flow running in this process, between a stub model and the fixture
 * providers. `reset` puts every one back to its default before a test. With
 * `opensSockets` false only the queues run by themselves: each test holds the
 * sockets.
 */
export const startChannelFlow = async (args: {
  prefix: string;
  opensSockets?: boolean;
}) => {
  process.env.CHANNEL_DELIVERY_RETRY_BASE_MS = '1';
  process.env.CHANNEL_WORKER_INTERVAL_MS = '25';
  const modelRequests: ModelRequest[] = [];
  const heard = hearChannelEvents();
  let answer = echo;
  let sequence = 0;

  const model = await startStubChatProvider({
    reply: (request) => {
      const seen = request as ModelRequest;
      modelRequests.push(seen);
      return answer({ text: lastUserText(seen), request: seen });
    },
  });
  const kinds = connectFixtureKinds();
  const discord = await startDiscordServer({ call: kinds.call });
  const provider = await startApis(kinds);
  const project = await setupChannelProject({
    prefix: args.prefix,
    policyActions: [],
  });
  startWorkers({ opensSockets: args.opensSockets ?? true });

  /** An agent the stub model answers for. */
  const createModelAgent = async (body: Record<string, unknown> = {}) => {
    sequence += 1;
    const providerId = await project.post('/api/v1/ai-providers', {
      project_id: project.projectId,
      name: `${args.prefix}-model-${sequence}`,
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: model.baseUrl,
    });
    return project.createAgent({ ai_provider_id: providerId, ...body });
  };

  const connect = channelConnector({
    project,
    createModelAgent,
    servers: { discord },
  });

  return {
    project,
    kinds,
    discord,
    apiRequests: provider.apiRequests,
    modelRequests,
    connect,
    createModelAgent,
    answerWith: (next: Answer) => {
      answer = next;
    },
    answerApiWith: provider.answerWith,
    eventsOf: heard.eventsOf,
    eventOf: heard.eventOf,
    posts: (driver: KindDriver) => {
      return postsOf({ driver, requests: kinds.requests });
    },
    reset: () => {
      answer = echo;
      provider.reset();
      modelRequests.length = 0;
      heard.reset();
      kinds.requests.length = 0;
    },
    stop: async () => {
      await stopWorkers();
      await discord.close();
      heard.stop();
      kinds.disconnect();
      await provider.close();
      await model.close();
    },
  };
};

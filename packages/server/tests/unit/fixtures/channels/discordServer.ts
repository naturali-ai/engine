import {
  createServer,
  type IncomingMessage,
  type RequestListener,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import { WebSocketServer } from 'ws';

import { discordGateway } from './discordServerGateway';
import {
  answerRoute,
  createWorld,
  refusalAnswer,
  type RestAnswer,
} from './discordServerRoutes';
import type { ProviderCall } from './providerPayload';

/**
 * Discord as its documentation describes it, REST and gateway, on this machine.
 * A bot's token is `<application id>.<secret>`; `revoked` in it is one Discord
 * rejects.
 */

export type DiscordRestRequest = {
  method: string;
  path: string;
  body: Record<string, unknown>;
};

const readBody = async (
  request: IncomingMessage
): Promise<Record<string, unknown>> => {
  let raw = '';
  for await (const chunk of request) raw += String(chunk);
  return raw ? JSON.parse(raw) : {};
};

/** The method the kind's driver names a posted message by. */
export const POST_MESSAGE = 'POST /channels/{id}/messages';

const POSTED_TO = /^\/channels\/(\d+)\/messages$/;

/** The REST API: what it was asked, and what a test has it answer instead. */
const discordRest = (args: {
  call: ProviderCall;
  gatewayUrl: () => string;
}) => {
  const requests: DiscordRestRequest[] = [];
  const world = createWorld();
  /**
   * Answers a request in place of Discord's own answer, until removed; `null`
   * drops the connection.
   */
  const overrides = new Map<
    string,
    () => RestAnswer | null | Promise<RestAnswer>
  >();

  /** Has the provider behind it take a post, or refuse it. */
  const post = async (request: DiscordRestRequest & { token: string }) => {
    const channelId = POSTED_TO.exec(request.path)?.[1];
    if (request.method !== 'POST' || !channelId) return;
    await args.call({
      method: POST_MESSAGE,
      token: request.token,
      payload: { channel_id: channelId, ...request.body },
    });
  };

  const answerOf = async (
    request: IncomingMessage
  ): Promise<RestAnswer | null> => {
    const { method = '', url: path = '' } = request;
    const token = String(request.headers.authorization).replace('Bot ', '');
    const body = await readBody(request);
    requests.push({ method, path: decodeURIComponent(path), body });
    const override = overrides.get(`${method} ${path}`);
    if (override) return override();
    if (path === '/gateway') {
      return { status: 200, body: { url: args.gatewayUrl() } };
    }
    try {
      await post({ method, path, body, token });
    } catch (error) {
      return refusalAnswer(error);
    }
    return answerRoute({ method, path, token, body, world });
  };

  const listener: RequestListener = (request, response) => {
    void answerOf(request).then((answer) => {
      if (!answer) {
        request.socket.destroy();
        return;
      }
      const { body, headers, status } = answer;
      response.writeHead(status, {
        'content-type': 'application/json',
        ...headers,
      });
      response.end(body === null ? undefined : JSON.stringify(body));
    });
  };
  return { requests, world, overrides, listener };
};

export const startDiscordServer = async (args: {
  /** The provider behind it, which records a post, and refuses or holds it. */
  call: ProviderCall;
}) => {
  let url = '';
  const gatewayUrl = () => {
    return url.replace('http', 'ws');
  };
  const { listener, ...rest } = discordRest({ call: args.call, gatewayUrl });
  const server = createServer(listener);
  const sockets = new WebSocketServer({ server });
  const gateway = discordGateway({ sockets, resumeUrl: gatewayUrl });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const before = process.env.DISCORD_API_URL;
  process.env.DISCORD_API_URL = url;

  return {
    ...rest,
    ...gateway,
    /** The requests of one method whose path matches. */
    requestsTo: (method: string, pattern: RegExp) => {
      return rest.requests.filter((request) => {
        return request.method === method && pattern.test(request.path);
      });
    },
    close: async () => {
      if (before === undefined) delete process.env.DISCORD_API_URL;
      else process.env.DISCORD_API_URL = before;
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

export type DiscordServer = Awaited<ReturnType<typeof startDiscordServer>>;

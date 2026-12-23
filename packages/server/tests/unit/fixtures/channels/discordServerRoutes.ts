import { DomainError } from 'src/errors';

import { applicationOfToken } from './discordServerGateway';

/** What Discord's REST API answers, and what it knows. */

/** The channel of a person's direct messages: this, then their id. */
export const DIRECT_CHANNEL_PREFIX = '900';

export type RestAnswer = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

/** What Discord answers where the provider under `call` refuses. */
export const refusalAnswer = (error: unknown): RestAnswer => {
  const meta = error instanceof DomainError ? error.meta : undefined;
  const wait = meta?.retry_after_ms;
  return {
    status: Number(meta?.provider_status ?? 400),
    body: { message: 'refused' },
    ...(typeof wait === 'number' && {
      headers: { 'retry-after': String(wait / 1000) },
    }),
  };
};

/** The posts a `nonce` names once, and the threads each message has. */
export const createWorld = () => {
  return {
    /** What `GET /channels/{id}` answers; a text channel when absent. */
    channels: new Map<string, object>(),
    messages: new Map<string, object>(),
    threads: new Set<string>(),
    nonces: new Map<string, string>(),
    roles: [] as object[],
  };
};

type DiscordWorld = ReturnType<typeof createWorld>;

type Route = {
  method: string;
  pattern: RegExp;
  answer: (args: {
    ids: string[];
    body: Record<string, unknown>;
    token: string;
    world: DiscordWorld;
  }) => RestAnswer;
};

let posted = 0;

const ROUTES: readonly Route[] = [
  {
    method: 'GET',
    pattern: /^\/applications\/@me$/,
    answer: ({ token }) => {
      return token.includes('revoked')
        ? { status: 401, body: { message: '401: Unauthorized' } }
        : { status: 200, body: { id: applicationOfToken(token) } };
    },
  },
  {
    method: 'POST',
    pattern: /^\/users\/@me\/channels$/,
    answer: ({ body }) => {
      const id = `${DIRECT_CHANNEL_PREFIX}${body.recipient_id}`;
      return { status: 200, body: { id, type: 1 } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/channels\/(\d+)$/,
    answer: ({ ids: [id], world }) => {
      return {
        status: 200,
        body: world.channels.get(id) ?? { id, type: 0, parent_id: '1' },
      };
    },
  },
  {
    method: 'GET',
    pattern: /^\/channels\/(\d+)\/messages\/(\d+)$/,
    answer: ({ ids: [, id], world }) => {
      const message = world.messages.get(id);
      return message
        ? { status: 200, body: message }
        : { status: 404, body: { code: 10008 } };
    },
  },
  {
    method: 'POST',
    pattern: /^\/channels\/(\d+)\/messages\/(\d+)\/threads$/,
    answer: ({ ids: [parent, id], world }) => {
      if (world.threads.has(id)) return { status: 400, body: { code: 160004 } };
      world.threads.add(id);
      const thread = { id, type: 11, parent_id: parent };
      world.channels.set(id, thread);
      return { status: 201, body: thread };
    },
  },
  {
    method: 'POST',
    pattern: /^\/channels\/(\d+)\/messages$/,
    answer: ({ body, world }) => {
      const nonce = String(body.nonce);
      posted += 1;
      const id = world.nonces.get(nonce) ?? String(600_000 + posted);
      world.nonces.set(nonce, id);
      return { status: 200, body: { id } };
    },
  },
  {
    method: 'PUT',
    pattern: /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/,
    answer: () => {
      return { status: 204, body: null };
    },
  },
  {
    method: 'GET',
    pattern: /^\/guilds\/(\d+)\/roles$/,
    answer: ({ world }) => {
      return { status: 200, body: world.roles };
    },
  },
];

/** Discord's own answer to a request. */
export const answerRoute = (args: {
  method: string;
  path: string;
  token: string;
  body: Record<string, unknown>;
  world: DiscordWorld;
}): RestAnswer => {
  const { body, method, path, token, world } = args;
  const route = ROUTES.find((candidate) => {
    return candidate.method === method && candidate.pattern.test(path);
  });
  if (!route) return { status: 404, body: { message: '404: Not Found' } };
  const ids = (route.pattern.exec(path) ?? []).slice(1);
  return route.answer({ ids, body, token, world });
};

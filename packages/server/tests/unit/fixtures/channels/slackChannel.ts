import crypto from 'node:crypto';

import type {
  ChannelConnectionFields,
  ChannelDefinition,
  ChannelSurface,
  ChannelTransport,
  InboundMedia,
  InboundMessage,
  WebhookRequest,
} from 'src/lib/channelDefinition';
import { lastCharacters } from 'src/lib/maskedContact';

import {
  listAt,
  type ProviderCall,
  recordAt,
  sameSecret,
  secondsAt,
  textAt,
} from './providerPayload';

/**
 * Slack as a channel definition, written from its documented Events API and
 * Web API payloads. No deployment connects it.
 */

const SIGNATURE_AGE_SECONDS = 300;

const verifies = (args: {
  request: WebhookRequest;
  signingSecret: string;
}): boolean => {
  const { headers, body } = args.request;
  const timestamp = headers['x-slack-request-timestamp'] ?? '';
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!(age <= SIGNATURE_AGE_SECONDS)) return false;
  const signature = crypto
    .createHmac('sha256', args.signingSecret)
    .update(`v0:${timestamp}:`)
    .update(body)
    .digest('hex');
  return sameSecret(headers['x-slack-signature'] ?? '', `v0=${signature}`);
};

const mediaOf = (event: Record<string, unknown>): InboundMedia[] => {
  return listAt({ value: event, key: 'files' }).map((file) => {
    return {
      id: textAt({ value: file, key: 'url_private_download' }) ?? '',
      contentType: textAt({ value: file, key: 'mimetype' }) ?? '',
      filename: textAt({ value: file, key: 'name' }),
    };
  });
};

/** A mention in a channel arrives twice, as `message` and as `app_mention`. */
const SURFACE_OF_EVENT: Record<
  string,
  ((event: object) => 'dm' | 'channel' | null) | undefined
> = {
  message: (event) => {
    return textAt({ value: event, key: 'channel_type' }) === 'im' ? 'dm' : null;
  },
  app_mention: () => {
    return 'channel';
  },
};

const surfaceOf = (event: object): 'dm' | 'channel' | null => {
  return (
    SURFACE_OF_EVENT[textAt({ value: event, key: 'type' }) ?? '']?.(event) ??
    null
  );
};

const parse = ({ raw }: { raw: object }): InboundMessage | null => {
  const event = recordAt({ value: raw, key: 'event' });
  const user = textAt({ value: event, key: 'user' });
  const ts = textAt({ value: event, key: 'ts' });
  const provider = textAt({ value: event, key: 'channel' });
  const team = textAt({ value: raw, key: 'team_id' });
  if (!user || !ts || !provider || !team || 'bot_id' in event) return null;
  const surface = surfaceOf(event);
  if (!surface) return null;
  return {
    type: 'message',
    surface,
    place: `${team}:${surface === 'dm' ? user : provider}`,
    thread: textAt({ value: event, key: 'thread_ts' }),
    messageId: ts,
    sentAt: secondsAt({ value: event, key: 'ts' }),
    author: { id: `${team}:${user}`, displayName: null },
    addressedToBot: true,
    text: textAt({ value: event, key: 'text' }) ?? '',
    quotedText: null,
    media: mediaOf(event),
    attributes: { team_id: team, in_thread: 'thread_ts' in event },
  };
};

const tokenOf = (credentials: Record<string, unknown>): string => {
  return textAt({ value: credentials, key: 'bot_token' }) ?? '';
};

/** Every surface answers in a thread, opened under the message it answers. */
const surface = (args: {
  call: ProviderCall;
  name: string;
  title: string;
  audience: ChannelSurface['audience'];
  pattern: RegExp;
}): ChannelSurface => {
  const { call, name, title, audience, pattern } = args;
  return {
    name,
    title,
    audience,
    place: { prefix: name, pattern },
    conversation: {
      by: 'thread',
      start: async ({ message }) => {
        return { place: message.place, thread: message.messageId };
      },
    },
    prepare: ({ target, text }) => {
      // `chat.postMessage` takes a user's id as the channel of their direct
      // messages.
      const [, channel] = target.place.split(':');
      return [
        {
          channel,
          ...(target.thread !== '' && { thread_ts: target.thread }),
          text,
        },
      ];
    },
    post: async ({ channel, payload }) => {
      const answer = await call({
        method: 'chat.postMessage',
        token: tokenOf(channel.credentials),
        payload,
      });
      return { messageId: textAt({ value: answer, key: 'ts' }) };
    },
    react: async ({ channel, message, emoji }) => {
      await call({
        method: 'reactions.add',
        token: tokenOf(channel.credentials),
        payload: {
          channel: message.place.split(':')[1],
          timestamp: message.messageId,
          name: emoji,
        },
      });
    },
  };
};

const connection = (call: ProviderCall): ChannelDefinition['connection'] => {
  const connect = async (input: {
    config: Record<string, unknown>;
    credentials: Record<string, unknown>;
  }): Promise<ChannelConnectionFields> => {
    const account = await call({
      method: 'auth.test',
      token: tokenOf(input.credentials),
      payload: {},
    });
    const team = textAt({ value: account, key: 'team_id' }) ?? '';
    const bot = textAt({ value: account, key: 'user_id' }) ?? '';
    return {
      routingKey: team,
      transport: 'webhook',
      config: { ...input.config, team_id: team, bot_user_id: bot },
      credentials: input.credentials,
      credentialsExpireAt: null,
    };
  };
  return {
    connect,
    update: ({ channel, config, credentials }) => {
      return connect({
        config: config ?? channel.config,
        credentials: credentials ?? channel.credentials,
      });
    },
    teardown: async ({ channel }) => {
      await call({
        method: 'auth.revoke',
        token: tokenOf(channel.credentials),
        payload: {},
      });
    },
    reaches: null,
    toWire: ({ team_id, bot_user_id }) => {
      return { team_id, bot_user_id };
    },
  };
};

const webhook = (signingSecret: string): ChannelTransport => {
  return {
    type: 'webhook',
    url: 'app',
    receive: ({ request }) => {
      if (!verifies({ request, signingSecret })) {
        return { type: 'rejected', status: 401 };
      }
      const raw: unknown = JSON.parse(request.body.toString('utf8'));
      if (textAt({ value: raw, key: 'type' }) === 'url_verification') {
        const body = textAt({ value: raw, key: 'challenge' }) ?? '';
        return { type: 'reply', status: 200, body };
      }
      const event = recordAt({ value: raw, key: 'event' });
      return {
        type: 'events',
        undelivered: [],
        events: [
          {
            routingKey: textAt({ value: raw, key: 'team_id' }) ?? '',
            dedupeKey: textAt({ value: raw, key: 'event_id' }) ?? '',
            orderKey: textAt({ value: event, key: 'channel' }) ?? '',
            raw: Object(raw),
          },
        ],
      };
    },
  };
};

export const slackChannel = (args: {
  call: ProviderCall;
  signingSecret: string;
}): ChannelDefinition => {
  const { call, signingSecret } = args;
  return {
    kind: 'slack',
    title: 'Slack',
    textLimit: 4000,
    formatting: 'mrkdwn',
    surfaces: [
      surface({
        call,
        name: 'dm',
        title: 'Direct message',
        audience: 'one',
        pattern: /^T[A-Z0-9]+:[UW][A-Z0-9]+$/,
      }),
      surface({
        call,
        name: 'channel',
        title: 'Channel',
        audience: 'many',
        pattern: /^T[A-Z0-9]+:[CG][A-Z0-9]+$/,
      }),
    ],
    predicates: [
      {
        name: 'in_thread',
        reads: 'conversation',
        type: 'boolean',
        evaluate: ({ value, facts }) => {
          return facts.attributes.in_thread === value;
        },
      },
    ],
    configKeys: [
      { name: 'reaction', schema: { type: 'string' }, actions: ['oneshot'] },
      {
        name: 'suggested_prompts',
        schema: { type: 'array', items: { type: 'string' } },
        actions: ['agent'],
      },
    ],
    transports: [webhook(signingSecret)],
    parse,
    composeUrl: null,
    handle: ({ config }) => {
      const { reaction } = config;
      return typeof reaction === 'string'
        ? { type: 'answer', oneshot: { mode: 'react', emoji: reaction } }
        : { type: 'answer' };
    },
    maskContact: lastCharacters,
    connection: connection(call),
  };
};

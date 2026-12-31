import crypto from 'node:crypto';

import type {
  ChannelConnectionFields,
  ChannelDefinition,
  ChannelSurface,
  ChannelTransport,
  ConnectedChannel,
  InboundMedia,
  InboundMessage,
  PlaceMoved,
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
 * Telegram as a channel definition, written from the documented Bot API. No
 * deployment connects it.
 */

const tokenOf = (credentials: Record<string, unknown>): string => {
  return textAt({ value: credentials, key: 'bot_token' }) ?? '';
};

/** A bot's token is `<bot id>:<secret>`. */
const botIdOf = (credentials: Record<string, unknown>): string => {
  return tokenOf(credentials).split(':')[0];
};

const mediaOf = (message: Record<string, unknown>): InboundMedia[] => {
  // The sizes of one photo, the largest last.
  const photo = listAt({ value: message, key: 'photo' }).at(-1);
  const files = [
    { file: photo, contentType: 'image/jpeg' },
    { file: message.voice, contentType: 'audio/ogg' },
    { file: message.document, contentType: 'application/octet-stream' },
  ];
  return files.flatMap(({ file, contentType }) => {
    const id = textAt({ value: file, key: 'file_id' });
    if (!id) return [];
    return [
      {
        id,
        contentType: textAt({ value: file, key: 'mime_type' }) ?? contentType,
        filename: textAt({ value: file, key: 'file_name' }),
      },
    ];
  });
};

const surfaceOf = (args: {
  chat: Record<string, unknown>;
  message: Record<string, unknown>;
}): 'dm' | 'topic' | 'group' => {
  if (args.chat.type === 'private') return 'dm';
  return args.message.is_topic_message === true ? 'topic' : 'group';
};

const parse = ({
  raw,
}: {
  raw: object;
}): InboundMessage | PlaceMoved | null => {
  const message = recordAt({ value: raw, key: 'message' });
  const chat = recordAt({ value: message, key: 'chat' });
  const from = recordAt({ value: message, key: 'from' });
  const place = textAt({ value: chat, key: 'id' });
  if (!place) return null;
  // A group upgraded to a supergroup takes another id.
  const movedTo = textAt({ value: message, key: 'migrate_to_chat_id' });
  if (movedTo) {
    return { type: 'place_moved', surface: 'group', from: place, to: movedTo };
  }
  const authorId = textAt({ value: from, key: 'id' });
  const messageId = textAt({ value: message, key: 'message_id' });
  if (!authorId || !messageId || from.is_bot === true) return null;
  const surface = surfaceOf({ chat, message });
  const mentioned = listAt({ value: message, key: 'entities' }).some(
    (entity) => {
      const type = textAt({ value: entity, key: 'type' });
      return type === 'mention' || type === 'bot_command';
    }
  );
  return {
    type: 'message',
    surface,
    place,
    thread:
      surface === 'topic'
        ? textAt({ value: message, key: 'message_thread_id' })
        : '',
    messageId,
    sentAt: secondsAt({ value: message, key: 'date' }),
    author: {
      id: authorId,
      displayName: textAt({ value: from, key: 'first_name' }),
    },
    addressedToBot: surface === 'dm' || mentioned,
    text:
      textAt({ value: message, key: 'text' }) ??
      textAt({ value: message, key: 'caption' }) ??
      '',
    quotedText: textAt({
      value: recordAt({ value: message, key: 'reply_to_message' }),
      key: 'text',
    }),
    media: mediaOf(message),
    attributes: {
      username: textAt({ value: from, key: 'username' }),
      language: textAt({ value: from, key: 'language_code' }),
    },
  };
};

type Send = (args: {
  channel: ConnectedChannel;
  method: string;
  payload: object;
}) => Promise<Record<string, unknown>>;

const sender = (call: ProviderCall): Send => {
  return async ({ channel, method, payload }) => {
    const answer = await call({
      method,
      token: tokenOf(channel.credentials),
      payload,
    });
    return recordAt({ value: answer, key: 'result' });
  };
};

const posting = (
  send: Send
): Pick<ChannelSurface, 'prepare' | 'post' | 'downloadMedia' | 'react'> => {
  return {
    prepare: ({ target, text }) => {
      return [
        {
          chat_id: target.place,
          ...(target.thread !== '' && {
            message_thread_id: Number(target.thread),
          }),
          text,
          parse_mode: 'HTML',
        },
      ];
    },
    post: async ({ channel, payload }) => {
      const sent = await send({ channel, method: 'sendMessage', payload });
      return { messageId: textAt({ value: sent, key: 'message_id' }) };
    },
    downloadMedia: async ({ channel, media }) => {
      const file = await send({
        channel,
        method: 'getFile',
        payload: { file_id: media.id },
      });
      return Buffer.from(textAt({ value: file, key: 'file_path' }) ?? '');
    },
    react: async ({ channel, message, emoji }) => {
      await send({
        channel,
        method: 'setMessageReaction',
        payload: {
          chat_id: message.place,
          message_id: Number(message.messageId),
          reaction: [{ type: 'emoji', emoji }],
        },
      });
    },
  };
};

const surfaces = (send: Send): ChannelDefinition['surfaces'] => {
  const common = posting(send);
  return [
    {
      ...common,
      name: 'dm',
      title: 'Private chat',
      audience: 'one',
      place: { prefix: 'dm', pattern: /^\d+$/ },
      conversation: { by: 'place' },
    },
    {
      ...common,
      name: 'group',
      title: 'Group',
      audience: 'many',
      place: { prefix: 'group', pattern: /^-\d+$/ },
      conversation: { by: 'place' },
    },
    {
      ...common,
      name: 'topic',
      title: 'Group topic',
      audience: 'many',
      // A topic belongs to its group, which is the address.
      place: { prefix: 'group', pattern: /^-\d+$/ },
      conversation: {
        by: 'thread',
        start: async ({ channel, message, title }) => {
          const topic = await send({
            channel,
            method: 'createForumTopic',
            payload: { chat_id: message.place, name: title },
          });
          return {
            place: message.place,
            thread: textAt({ value: topic, key: 'message_thread_id' }) ?? '',
          };
        },
      },
    },
  ];
};

/**
 * What a webhook of the deployment is registered with: it names the bot and
 * proves the caller without reading a stored credential.
 */
export const telegramSecretToken = (args: {
  webhookKey: string;
  botId: string;
}): string => {
  const signature = crypto
    .createHmac('sha256', args.webhookKey)
    .update(args.botId)
    .digest('hex');
  return `${args.botId}_${signature}`;
};

const webhook = (webhookKey: string): ChannelTransport => {
  return {
    type: 'webhook',
    url: 'channel',
    receive: ({ request: { headers, body } }) => {
      const presented = headers['x-telegram-bot-api-secret-token'] ?? '';
      const botId = presented.split('_')[0];
      if (!sameSecret(presented, telegramSecretToken({ webhookKey, botId }))) {
        return { type: 'rejected', status: 401 };
      }
      const raw: unknown = JSON.parse(body.toString('utf8'));
      const message = recordAt({ value: raw, key: 'message' });
      const chat = recordAt({ value: message, key: 'chat' });
      return {
        type: 'events',
        undelivered: [],
        events: [
          {
            routingKey: botId,
            dedupeKey: textAt({ value: raw, key: 'update_id' }) ?? '',
            orderKey: textAt({ value: chat, key: 'id' }) ?? '',
            raw: Object(raw),
          },
        ],
      };
    },
  };
};

const connection = (args: {
  call: ProviderCall;
  webhookKey: string;
  webhookUrl: string;
}): ChannelDefinition['connection'] => {
  const { call, webhookKey, webhookUrl } = args;
  const send = sender(call);
  const connect = async (input: {
    config: Record<string, unknown>;
    credentials: Record<string, unknown>;
  }): Promise<ChannelConnectionFields> => {
    const answer = await call({
      method: 'getMe',
      token: tokenOf(input.credentials),
      payload: {},
    });
    const bot = recordAt({ value: answer, key: 'result' });
    return {
      routingKey: textAt({ value: bot, key: 'id' }) ?? '',
      transport: 'webhook',
      config: {
        ...input.config,
        username: textAt({ value: bot, key: 'username' }),
        joins_groups: bot.can_join_groups === true,
      },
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
    provision: async ({ channel }) => {
      const botId = botIdOf(channel.credentials);
      await send({
        channel,
        method: 'setWebhook',
        payload: {
          url: `${webhookUrl}/${channel.id}`,
          secret_token: telegramSecretToken({ webhookKey, botId }),
          allowed_updates: ['message'],
        },
      });
    },
    teardown: async ({ channel }) => {
      await send({ channel, method: 'deleteWebhook', payload: {} });
    },
    toWire: ({ username, joins_groups }) => {
      return { username, joins_groups };
    },
    reaches: ({ config, surface }) => {
      return surface === 'dm' || config.joins_groups === true;
    },
  };
};

export const telegramChannel = (args: {
  call: ProviderCall;
  /** Signs the `secret_token` a webhook of the deployment is registered with. */
  webhookKey: string;
  webhookUrl: string;
}): ChannelDefinition => {
  return {
    kind: 'telegram',
    title: 'Telegram',
    textLimit: 4096,
    formatting: 'html',
    surfaces: surfaces(sender(args.call)),
    predicates: [
      {
        name: 'sender_username',
        reads: 'sender',
        type: 'string',
        evaluate: ({ value, facts }) => {
          return facts.attributes.username === value;
        },
      },
    ],
    configKeys: [
      {
        name: 'disable_link_preview',
        schema: { type: 'boolean' },
        actions: ['agent', 'oneshot', 'message'],
      },
      {
        name: 'group_replies',
        schema: { type: 'string', enum: ['mentions', 'all'] },
        actions: ['agent', 'oneshot'],
      },
    ],
    transports: [webhook(args.webhookKey)],
    parse,
    composeUrl: null,
    maskContact: lastCharacters,
    connection: connection(args),
  };
};

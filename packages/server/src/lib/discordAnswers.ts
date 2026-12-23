import type {
  ChannelConfigKey,
  ChannelDefinition,
  ChannelSurface,
  InboundMessage,
  MessageHandling,
  OneshotReply,
} from './channelDefinition';
import { CHANNEL_ACTIONS } from './channelDefinition';
import { botTokenOf } from './discordConnection';
import { directChannelOf } from './discordDirectory';
import { numberAt, recordAt, textAt, textsAt } from './discordPayload';
import {
  askDiscord,
  callDiscord,
  discordRefusal,
  downloadFromDiscord,
} from './discordRest';

/** What a Discord channel makes of a message, and how it answers one. */

const STRING_LIST = { type: 'array', items: { type: 'string' } } as const;

const REPLIES: Record<string, (emoji: string) => OneshotReply> = {
  thread: () => {
    return { mode: 'thread' };
  },
  mention: () => {
    return { mode: 'message' };
  },
  react: (emoji) => {
    return { mode: 'react', emoji };
  },
  react_or_mention: (emoji) => {
    return { mode: 'react_or_message', emoji };
  },
  none: () => {
    return { mode: 'none' };
  },
};

const DEFAULT_REACTION = '\u2705';

export const discordConfigKeys: readonly ChannelConfigKey[] = [
  { name: 'allowed_role_ids', schema: STRING_LIST, actions: CHANNEL_ACTIONS },
  { name: 'allowed_user_ids', schema: STRING_LIST, actions: CHANNEL_ACTIONS },
  {
    name: 'use_replied_message',
    schema: { type: 'boolean' },
    actions: ['agent', 'oneshot', 'message'],
  },
  {
    name: 'empty_mention_text',
    schema: { type: 'string' },
    actions: ['agent', 'oneshot', 'message'],
  },
  {
    name: 'reply',
    schema: { type: 'string', enum: Object.keys(REPLIES) },
    actions: ['oneshot'],
  },
  { name: 'reaction', schema: { type: 'string' }, actions: ['oneshot'] },
  {
    name: 'forward_user_id',
    schema: { type: 'boolean' },
    actions: ['oneshot'],
  },
];

/**
 * Whether the lists admit the author. One that is empty admits everyone, and
 * so does a role list in a direct message, which carries no roles.
 */
const admits = (args: {
  config: Record<string, unknown>;
  message: InboundMessage;
}): boolean => {
  const { config, message } = args;
  const users = textsAt({ value: config, key: 'allowed_user_ids' });
  const roles =
    message.surface === 'dm'
      ? []
      : textsAt({ value: config, key: 'allowed_role_ids' });
  if (users.length === 0 && roles.length === 0) return true;
  return (
    users.includes(message.author.id) ||
    textsAt({ value: message.attributes, key: 'role_ids' }).some((role) => {
      return roles.includes(role);
    })
  );
};

/** What a mention that says nothing becomes. */
const handleBare = (args: {
  config: Record<string, unknown>;
  message: InboundMessage;
}):
  | Pick<Extract<MessageHandling, { type: 'answer' }>, 'text'>
  | string
  | null => {
  const { config, message } = args;
  if (config.use_replied_message === true && message.quotedText) {
    return { text: message.quotedText };
  }
  return textAt({ value: config, key: 'empty_mention_text' });
};

export const handleDiscordMessage: NonNullable<ChannelDefinition['handle']> = ({
  action,
  config,
  message,
}) => {
  if (!admits({ config, message })) return { type: 'ignore' };
  // A fixed text reads no file, so one alone says nothing to it.
  const says =
    message.text !== '' || (action !== 'message' && message.media.length > 0);
  const bare = says ? {} : handleBare({ config, message });
  if (bare === null) return { type: 'ignore' };
  if (typeof bare === 'string') return { type: 'reply', text: bare };
  const reply = REPLIES[textAt({ value: config, key: 'reply' }) ?? 'react'];
  return {
    type: 'answer',
    ...bare,
    // The gateway's own id of the author, never text the model wrote.
    ...(config.forward_user_id === true && {
      toolContext: { discord_user_id: message.author.id },
    }),
    oneshot: reply(
      textAt({ value: config, key: 'reaction' }) ?? DEFAULT_REACTION
    ),
  };
};

/** A message already has the thread asked for: its id is the message's own. */
const THREAD_EXISTS = 160004;
const ARCHIVE_AFTER_MINUTES = 1440;

const startThread: Extract<
  ChannelSurface['conversation'],
  { by: 'thread' }
>['start'] = async ({ channel, message, title }) => {
  const { messageId, place } = message;
  const answer = await askDiscord({
    token: botTokenOf(channel),
    method: 'POST',
    path: `/channels/${place}/messages/${messageId}/threads`,
    body: { name: title, auto_archive_duration: ARCHIVE_AFTER_MINUTES },
  });
  if (numberAt({ value: answer.body, key: 'code' }) === THREAD_EXISTS) {
    return { place, thread: messageId };
  }
  if (!answer.ok) throw discordRefusal(answer);
  const thread = textAt({ value: answer.body, key: 'id' });
  if (!thread) throw new Error('Discord named no thread');
  return { place, thread };
};

const downloadMedia: ChannelSurface['downloadMedia'] = ({
  maxBytes,
  media,
}) => {
  return downloadFromDiscord({ url: media.id, maxBytes });
};

const postMessage: ChannelSurface['post'] = async ({
  channel,
  idempotencyKey,
  payload,
}) => {
  const sent = await callDiscord({
    token: botTokenOf(channel),
    method: 'POST',
    path: `/channels/${textAt({ value: payload, key: 'channel_id' })}/messages`,
    body: {
      ...recordAt({ value: payload, key: 'body' }),
      nonce: idempotencyKey,
      enforce_nonce: true,
    },
  });
  return { messageId: textAt({ value: sent, key: 'id' }) };
};

const react: ChannelSurface['react'] = async ({ channel, emoji, message }) => {
  const channelId = textAt({ value: message.attributes, key: 'channel_id' });
  await callDiscord({
    token: botTokenOf(channel),
    method: 'PUT',
    path: `/channels/${channelId}/messages/${message.messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
  });
};

/**
 * A model's answer can name `@everyone`, a role or a person: Discord parses no
 * mention in it, and only `addressee`, whom it starts with, is notified.
 */
const messageRequest = (args: {
  channelId: string;
  text: string;
  addressee: string | null;
}): object => {
  const { addressee, channelId, text } = args;
  return {
    channel_id: channelId,
    body: {
      content: addressee ? `<@${addressee}> ${text}` : text,
      allowed_mentions: {
        parse: [],
        ...(addressee && { users: [addressee] }),
      },
    },
  };
};

const PLACE = /^\d+$/;

export const discordSurfaces: ChannelDefinition['surfaces'] = [
  {
    name: 'dm',
    title: 'Direct message',
    audience: 'one',
    place: { prefix: 'dm', pattern: PLACE },
    conversation: { by: 'place' },
    prepare: async ({ channel, target, text }) => {
      const channelId = await directChannelOf({
        token: botTokenOf(channel),
        channelId: channel.id,
        userId: target.place,
      });
      return [messageRequest({ channelId, text, addressee: null })];
    },
    post: postMessage,
    downloadMedia,
    react,
  },
  {
    name: 'guild_thread',
    title: 'Server thread',
    audience: 'many',
    // A thread belongs to its text channel, which is the address.
    place: { prefix: 'channel', pattern: PLACE },
    conversation: { by: 'thread', start: startThread },
    prepare: ({ answers, part, target, text }) => {
      // Who asked would not find an answer beside a message in a busy channel.
      const addressee =
        target.beside && part === 0 ? (answers?.authorId ?? null) : null;
      return [
        messageRequest({
          channelId: target.thread || target.place,
          text,
          addressee,
        }),
      ];
    },
    post: postMessage,
    downloadMedia,
    react,
  },
];

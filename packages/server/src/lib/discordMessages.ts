import type {
  ConnectedChannel,
  InboundMedia,
  InboundMessage,
  RawInbound,
} from './channelDefinition';
import { endsLinkCode } from './channelLinkCode';
import { botTokenOf, modesOf } from './discordConnection';
import {
  botRoleIn,
  rememberDirectChannel,
  threadParentOf,
} from './discordDirectory';
import { listAt, numberAt, recordAt, textAt, textsAt } from './discordPayload';
import { askDiscord, discordRefusal } from './discordRest';

/** Reads Discord's `MESSAGE_CREATE`: which ones to keep, and what each says. */

/** A message a person wrote: a plain one, or a reply. */
const WRITTEN_TYPES: readonly number[] = [0, 19];

const isWritten = (message: unknown): boolean => {
  const author = recordAt({ value: message, key: 'author' });
  return (
    WRITTEN_TYPES.includes(numberAt({ value: message, key: 'type' }) ?? 0) &&
    textAt({ value: message, key: 'webhook_id' }) === null &&
    author.bot !== true &&
    textAt({ value: author, key: 'id' }) !== null
  );
};

const contentOf = (message: unknown): string => {
  return (textAt({ value: message, key: 'content' }) ?? '').trim();
};

const mentionsUser = (args: { message: unknown; userId: string }): boolean => {
  return listAt({ value: args.message, key: 'mentions' }).some((user) => {
    return textAt({ value: user, key: 'id' }) === args.userId;
  });
};

/** Whether the bot may be spoken to, before anything is looked up. */
const mayNameBot = (args: { message: unknown; botUserId: string }): boolean => {
  return (
    mentionsUser({ message: args.message, userId: args.botUserId }) ||
    textsAt({ value: args.message, key: 'mention_roles' }).length > 0
  );
};

/** Whether the channel's modes serve where the message was written. */
const isServed = (args: {
  config: Record<string, unknown>;
  message: unknown;
}): boolean => {
  const modes = modesOf(args.config);
  return textAt({ value: args.message, key: 'guild_id' }) === null
    ? modes.dms
    : modes.mention_threads;
};

/** Whether a person wrote something in it that the channel may answer. */
const isWorthReading = (args: {
  config: Record<string, unknown>;
  message: unknown;
}): boolean => {
  const { message } = args;
  // Neither text nor file: the application lacks the Message Content intent.
  const says =
    contentOf(message) !== '' ||
    listAt({ value: message, key: 'attachments' }).length > 0;
  return says && isWritten(message) && isServed(args);
};

/**
 * The event to store for a message, or `null` for one no channel answers: most
 * of what a server says is dropped here, unstored. A thread's messages share
 * its id as their order. So does a mention outside one, because a thread opened
 * under a message takes the message's id: what is written there is read after
 * the mention that opened it.
 */
export const discordEventOf = async (args: {
  channel: ConnectedChannel;
  botUserId: string;
  message: Record<string, unknown>;
}): Promise<RawInbound | null> => {
  const { botUserId, channel, message } = args;
  const id = textAt({ value: message, key: 'id' });
  const channelId = textAt({ value: message, key: 'channel_id' });
  if (!id || !channelId) return null;
  if (!isWorthReading({ config: channel.config, message })) return null;
  const raw = { bot_user_id: botUserId, message };
  if (textAt({ value: message, key: 'guild_id' }) === null) {
    return { dedupeKey: id, orderKey: channelId, raw };
  }
  // Asked again when the event is read, if Discord does not answer now.
  const parent = await threadParentOf({
    token: botTokenOf(channel),
    channelId,
  }).catch(() => {
    return undefined;
  });
  if (parent !== null) {
    return {
      dedupeKey: id,
      orderKey: channelId,
      raw: { ...raw, ...(parent && { parent_id: parent }) },
    };
  }
  return mayNameBot({ message, botUserId }) || endsLinkCode(contentOf(message))
    ? { dedupeKey: id, orderKey: id, raw: { ...raw, parent_id: null } }
    : null;
};

/** The text without the bot's own mention, so the agent reads the question. */
const withoutMention = (args: {
  content: string;
  botUserId: string;
  roleId: string | null;
}): string => {
  const { botUserId, content, roleId } = args;
  return content
    .replace(
      /[ \t]*<@([!&]?)(\d+)>[ \t]*/g,
      (raw, sign: string, id: string) => {
        return id === (sign === '&' ? roleId : botUserId) ? ' ' : raw;
      }
    )
    .trim();
};

/**
 * Each `<@id>` as `@name`, from the users the message says it mentions. One it
 * does not name stays as Discord wrote it.
 */
const withNames = (args: { content: string; message: unknown }): string => {
  const mentions = listAt({ value: args.message, key: 'mentions' });
  return args.content.replace(/<@!?(\d+)>/g, (raw: string, id: string) => {
    const user = mentions.find((candidate) => {
      return textAt({ value: candidate, key: 'id' }) === id;
    });
    const name =
      textAt({
        value: recordAt({ value: user, key: 'member' }),
        key: 'nick',
      }) ??
      textAt({ value: user, key: 'global_name' }) ??
      textAt({ value: user, key: 'username' });
    return name ? `@${name}` : raw;
  });
};

const displayNameOf = (message: unknown): string | null => {
  const author = recordAt({ value: message, key: 'author' });
  return (
    textAt({
      value: recordAt({ value: message, key: 'member' }),
      key: 'nick',
    }) ??
    textAt({ value: author, key: 'global_name' }) ??
    textAt({ value: author, key: 'username' })
  );
};

const mediaOf = (message: unknown): InboundMedia[] => {
  return listAt({ value: message, key: 'attachments' }).map((attachment) => {
    return {
      id: textAt({ value: attachment, key: 'url' }) ?? '',
      contentType: textAt({ value: attachment, key: 'content_type' }) ?? '',
      filename: textAt({ value: attachment, key: 'filename' }),
    };
  });
};

/** What a message says that a reply answers; `null` where it is gone. */
const readMessage = async (args: {
  token: string;
  reference: Record<string, unknown>;
  channelId: string;
}): Promise<unknown> => {
  const { reference, token } = args;
  const id = textAt({ value: reference, key: 'message_id' });
  if (!id) return null;
  const place =
    textAt({ value: reference, key: 'channel_id' }) ?? args.channelId;
  const answer = await askDiscord({
    token,
    method: 'GET',
    path: `/channels/${place}/messages/${id}`,
  });
  if (answer.ok) return answer.body;
  if (answer.status === 403 || answer.status === 404) return null;
  throw discordRefusal(answer);
};

/** The text of the message a reply answers, which Discord mostly sends along. */
const quotedTextOf = async (args: {
  token: string;
  message: Record<string, unknown>;
  channelId: string;
  /** Whether to ask Discord for one it did not send along. */
  asks: boolean;
}): Promise<string | null> => {
  const sent = recordAt({ value: args.message, key: 'referenced_message' });
  const quoted =
    contentOf(sent) || !args.asks
      ? sent
      : await readMessage({
          ...args,
          reference: recordAt({
            value: args.message,
            key: 'message_reference',
          }),
        });
  const content = contentOf(quoted);
  return content ? withNames({ content, message: quoted }) : null;
};

type Written = {
  token: string;
  message: Record<string, unknown>;
  messageId: string;
  sentAt: number | null;
  channelId: string;
  author: InboundMessage['author'];
};

const directMessage = (
  args: Written & { channel: ConnectedChannel }
): InboundMessage => {
  const { author, channelId, message } = args;
  rememberDirectChannel({
    channelId: args.channel.id,
    userId: author.id,
    directChannelId: channelId,
  });
  return {
    type: 'message',
    surface: 'dm',
    place: author.id,
    thread: null,
    messageId: args.messageId,
    sentAt: args.sentAt,
    author,
    addressedToBot: true,
    text: withNames({ content: contentOf(message), message }),
    quotedText: null,
    media: mediaOf(message),
    attributes: { channel_id: channelId },
  };
};

/** The bot's role, when the message names one: it counts as naming the bot. */
const roleNamed = async (
  args: Written & { guildId: string; botUserId: string }
): Promise<string | null> => {
  const roles = textsAt({ value: args.message, key: 'mention_roles' });
  if (roles.length === 0) return null;
  const roleId = await botRoleIn(args);
  return roleId !== null && roles.includes(roleId) ? roleId : null;
};

const sentAtOf = (message: unknown): number | null => {
  const at = Date.parse(textAt({ value: message, key: 'timestamp' }) ?? '');
  return Number.isNaN(at) ? null : at;
};

const serverMessage = async (
  args: Written & {
    guildId: string;
    botUserId: string;
    /** The thread's text channel; `null` outside a thread. */
    parentId: string | null;
  }
): Promise<InboundMessage | null> => {
  const { botUserId, channelId, message, parentId } = args;
  const roleId = await roleNamed(args);
  const addressedToBot =
    roleId !== null || mentionsUser({ message, userId: botUserId });
  // Outside a thread there is no dialogue to follow without a mention.
  if (
    !addressedToBot &&
    parentId === null &&
    !endsLinkCode(contentOf(message))
  ) {
    return null;
  }
  const media = mediaOf(message);
  const text = withNames({
    content: withoutMention({
      content: contentOf(message),
      botUserId,
      roleId,
    }),
    message,
  });
  return {
    type: 'message',
    surface: 'guild_thread',
    place: parentId ?? channelId,
    thread: parentId === null ? null : channelId,
    messageId: args.messageId,
    sentAt: args.sentAt,
    author: args.author,
    addressedToBot,
    text,
    quotedText: await quotedTextOf({
      ...args,
      asks: addressedToBot && text === '' && media.length === 0,
    }),
    media,
    attributes: {
      guild_id: args.guildId,
      channel_id: channelId,
      role_ids: textsAt({
        value: recordAt({ value: message, key: 'member' }),
        key: 'roles',
      }),
    },
  };
};

/** Reads a stored event, asking Discord for what the message leaves out. */
export const parseDiscordMessage = async (args: {
  channel: ConnectedChannel;
  raw: object;
}): Promise<InboundMessage | null> => {
  const { channel, raw } = args;
  const message = recordAt({ value: raw, key: 'message' });
  const botUserId = textAt({ value: raw, key: 'bot_user_id' });
  const messageId = textAt({ value: message, key: 'id' });
  const channelId = textAt({ value: message, key: 'channel_id' });
  const authorId = textAt({
    value: recordAt({ value: message, key: 'author' }),
    key: 'id',
  });
  if (!botUserId || !messageId || !channelId || !authorId) return null;
  const token = botTokenOf(channel);
  const written: Written = {
    token,
    message,
    messageId,
    sentAt: sentAtOf(message),
    channelId,
    author: { id: authorId, displayName: displayNameOf(message) },
  };
  const guildId = textAt({ value: message, key: 'guild_id' });
  if (guildId === null) return directMessage({ ...written, channel });
  const parentId =
    'parent_id' in raw
      ? textAt({ value: raw, key: 'parent_id' })
      : await threadParentOf({ token, channelId });
  return serverMessage({ ...written, guildId, botUserId, parentId });
};

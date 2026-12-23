import type {
  ChannelConnectionFields,
  ChannelDefinition,
  ConnectedChannel,
} from './channelDefinition';
import { channelHookPrefix } from './channelHookUrl';
import {
  invalidXField,
  X_CONFIG_SHOWN,
  X_CREDENTIAL_NAMES,
  type XConfig,
  type XCredentials,
} from './channelXAccount';
import {
  getPublicKeys,
  listWebhooks,
  textIn,
  type XBudget,
  xBudget,
} from './channelXApi';
import { generateChatKeys, matchesRegistered } from './channelXChat';
import { mintBearer, readBot, unavailable } from './channelXCredentials';

/**
 * Connects a bot: its token and its app's consumer key pair are enough. The
 * channel generates the bot's chat key, unless it is given one X knows.
 */

/** Bounds every call together: a quota's lock is held while one connects. */
const CONNECT_BUDGET_MS = 10_000;

type Bag = Record<string, unknown>;

/**
 * The credentials a body sends, each a text. A misspelled name is refused: a
 * chat key taken for absent would be replaced by a generated one.
 */
const readCredentials = (credentials: Bag): Partial<XCredentials> => {
  const read: Partial<XCredentials> = {};
  for (const [name, value] of Object.entries(credentials)) {
    if (value === undefined) continue;
    const field = `credentials.${name}`;
    const known = X_CREDENTIAL_NAMES.find((candidate) => {
      return candidate === name;
    });
    if (!known) {
      throw invalidXField({
        field,
        message: `An x channel has no \`${field}\`; it takes ${X_CREDENTIAL_NAMES.join(', ')}.`,
      });
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw invalidXField({ field, message: `\`${field}\` must be a text.` });
    }
    read[known] = value.trim();
  }
  return read;
};

const requiredCredential = (args: {
  sent: Partial<XCredentials>;
  name: keyof XCredentials;
}): string => {
  const { name, sent } = args;
  const value = sent[name];
  if (value) return value;
  const field = `credentials.${name}`;
  throw invalidXField({ field, message: `\`${field}\` is required.` });
};

/** The version of a key the bot registered already, sent with its private half. */
const readKeyVersion = (config: Bag): string | null => {
  for (const name of Object.keys(config)) {
    if (name === 'chat_key_version') continue;
    throw invalidXField({
      field: `config.${name}`,
      message: `An x channel connects with no \`config.${name}\`.`,
    });
  }
  return textIn(config, 'chat_key_version');
};

/** Refuses private keys that are not the ones the bot registered. */
const assertRegistered = async (args: {
  token: string;
  userId: string;
  privateKeys: string;
  version: string;
  budget: XBudget;
}): Promise<void> => {
  const registered = await getPublicKeys(args).catch((error: unknown) => {
    throw unavailable(error);
  });
  const matches = await matchesRegistered({
    privateKeys: args.privateKeys,
    registered: registered.find(({ version }) => {
      return version === args.version;
    }),
  });
  if (matches) return;
  throw invalidXField({
    field: 'credentials.chat_private_keys',
    message:
      matches === null
        ? '`credentials.chat_private_keys` is not an exported X Chat key, in base64.'
        : '`credentials.chat_private_keys` is not the key registered as `config.chat_key_version` on this bot.',
  });
};

const connectionFields = (args: {
  config: XConfig | Bag;
  credentials: XCredentials | Bag;
}): ChannelConnectionFields => {
  return {
    routingKey: String(args.config.bot_user_id),
    transport: 'webhook',
    config: args.config,
    credentials: args.credentials,
    credentialsExpireAt: null,
  };
};

/** What a bot connects with; `adopted` is a key it registered already. */
const readConnection = (args: { config: Bag; credentials: Bag }) => {
  const sent = readCredentials(args.credentials);
  const version = readKeyVersion(args.config);
  const privateKeys =
    version === null
      ? sent.chat_private_keys
      : requiredCredential({ sent, name: 'chat_private_keys' });
  if (privateKeys !== undefined && version === null) {
    throw invalidXField({
      field: 'config.chat_key_version',
      message:
        '`config.chat_key_version` names the version `credentials.chat_private_keys` is registered as: send both or neither.',
    });
  }
  return {
    token: requiredCredential({ sent, name: 'bot_token' }),
    consumerKey: requiredCredential({ sent, name: 'consumer_key' }),
    consumerSecret: requiredCredential({ sent, name: 'consumer_secret' }),
    adopted:
      privateKeys === undefined || version === null
        ? null
        : { privateKeys, version },
  };
};

type Connection = ChannelDefinition['connection'];

export const connectX = async (
  args: Parameters<Connection['connect']>[0] & { kind: string }
): Promise<ChannelConnectionFields> => {
  const { adopted, consumerKey, consumerSecret, token } = readConnection(args);
  // Refused before X is asked for anything it cannot be provisioned with.
  channelHookPrefix({ kind: args.kind });

  const budget = xBudget(CONNECT_BUDGET_MS);
  const bot = await readBot({ token, budget });
  await mintBearer({ consumerKey, consumerSecret, budget });
  if (adopted) {
    await assertRegistered({ token, userId: bot.id, ...adopted, budget });
  }
  // Stored before it is registered, so a registered key is never one lost.
  const generated = adopted ? null : await generateChatKeys();
  return connectionFields({
    config: {
      bot_user_id: bot.id,
      username: bot.username,
      chat_key_version: adopted?.version ?? null,
      webhook_id: null,
      subscription_id: null,
      pending_public_key: generated?.registration ?? null,
    },
    credentials: {
      bot_token: token,
      consumer_key: consumerKey,
      consumer_secret: consumerSecret,
      chat_private_keys: (adopted ?? generated)?.privateKeys ?? '',
    },
  });
};

/** The bot is fixed, and so are its keys: what it was written opens with no other. */
const assertUnchanged = (args: {
  channel: ConnectedChannel;
  config: Bag;
  sent: Partial<XCredentials>;
}): void => {
  const { channel, config, sent } = args;
  for (const [name, value] of Object.entries(config)) {
    const shown = X_CONFIG_SHOWN.some((candidate) => {
      return candidate === name;
    });
    if (shown && value === channel.config[name]) continue;
    throw invalidXField({
      field: `config.${name}`,
      message: `\`config.${name}\` of an x channel is fixed once it is connected.`,
    });
  }
  const keys = sent.chat_private_keys;
  if (keys === undefined || keys === channel.credentials.chat_private_keys) {
    return;
  }
  throw invalidXField({
    field: 'credentials.chat_private_keys',
    message:
      '`credentials.chat_private_keys` of an x channel is fixed once it is connected.',
  });
};

/** A rotated pair is the same app's: it sees the webhook this channel registered. */
const assertSameApp = async (args: {
  channel: ConnectedChannel;
  credentials: Bag;
  budget: XBudget;
}): Promise<void> => {
  const { budget, channel, credentials } = args;
  const rotated = (['consumer_key', 'consumer_secret'] as const).some(
    (name) => {
      return credentials[name] !== channel.credentials[name];
    }
  );
  if (!rotated) return;
  const token = await mintBearer({
    consumerKey: textIn(credentials, 'consumer_key') ?? '',
    consumerSecret: textIn(credentials, 'consumer_secret') ?? '',
    budget,
  });
  const hooks = await listWebhooks({ token, budget }).catch(
    (error: unknown) => {
      throw unavailable(error);
    }
  );
  const own = hooks.some(({ id }) => {
    return id === channel.config.webhook_id;
  });
  if (own) return;
  throw invalidXField({
    field: 'credentials.consumer_key',
    message:
      'This consumer key pair is of an app that does not hold the channel’s webhook. Send the new pair of the same app, or connect the bot again in another channel.',
  });
};

export const updateX: Connection['update'] = async (args) => {
  const { channel } = args;
  const sent = readCredentials(args.credentials ?? {});
  assertUnchanged({ channel, config: args.config ?? {}, sent });
  const credentials = { ...channel.credentials, ...sent };
  const budget = xBudget(CONNECT_BUDGET_MS);
  if (sent.bot_token !== undefined) {
    const bot = await readBot({ token: sent.bot_token, budget });
    if (bot.id !== channel.config.bot_user_id) {
      throw invalidXField({
        field: 'credentials.bot_token',
        message: `This bot token belongs to @${bot.username}, not this channel's bot.`,
      });
    }
  }
  await assertSameApp({ channel, credentials, budget });
  return connectionFields({ config: channel.config, credentials });
};

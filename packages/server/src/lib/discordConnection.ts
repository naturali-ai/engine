import createDebug from 'debug';

import { DomainError } from '../errors';
import type { ChannelDefinition, ConnectedChannel } from './channelDefinition';
import { postRefused } from './channelPost';
import { textAt } from './discordPayload';
import { askDiscord, type DiscordAnswer } from './discordRest';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';
import { providerMeta } from './providerRefusal';

/** What a Discord channel connects with: its application, its bot and its modes. */

const log = createDebug('naturali-engine:discord');

/** The conversations a channel answers in. */
export type DiscordModes = {
  dms: boolean;
  /**
   * A mention in a server opens a thread. Off by default: reading what follows
   * in the thread takes the Message Content intent, which the owner of the
   * application enables.
   */
  mention_threads: boolean;
};

const DEFAULT_MODES: DiscordModes = { dms: true, mention_threads: false };

/** A write waits on this check, so an unanswered one is given up early. */
const CHECK_TIMEOUT_MS = 5000;

const invalid = (args: { field: string; message: string }): DomainError => {
  return new DomainError('VALIDATION_FAILED', args.message, {
    field: args.field,
  });
};

const assertKnownKeys = (args: {
  bag: Record<string, unknown>;
  known: readonly string[];
  field: string;
}): void => {
  for (const key of Object.keys(args.bag)) {
    if (args.known.includes(key)) continue;
    throw invalid({
      field: args.field,
      message: `\`${args.field}\` of a Discord channel takes only ${args.known
        .map((name) => {
          return `\`${name}\``;
        })
        .join(' and ')}.`,
    });
  }
};

export const modesOf = (config: Record<string, unknown>): DiscordModes => {
  const stored = isPlainObject(config.modes) ? config.modes : {};
  const flag = (name: keyof DiscordModes): boolean => {
    const value = stored[name];
    return typeof value === 'boolean' ? value : DEFAULT_MODES[name];
  };
  return { dms: flag('dms'), mention_threads: flag('mention_threads') };
};

export const botTokenOf = (channel: ConnectedChannel): string => {
  return textAt({ value: channel.credentials, key: 'bot_token' }) ?? '';
};

/** The modes sent over the ones there are; a flag left out stays. */
const mergedModes = (args: {
  config: Record<string, unknown>;
  current: DiscordModes;
}): DiscordModes => {
  const { modes } = args.config;
  if (modes === undefined) return args.current;
  if (!isPlainObject(modes)) {
    throw invalid({
      field: 'config.modes',
      message: '`config.modes` must be an object.',
    });
  }
  assertKnownKeys({
    bag: modes,
    known: ['dms', 'mention_threads'],
    field: 'config.modes',
  });
  const flag = (name: keyof DiscordModes): boolean => {
    const value = modes[name];
    if (value === undefined) return args.current[name];
    if (typeof value === 'boolean') return value;
    throw invalid({
      field: `config.modes.${name}`,
      message: `\`config.modes.${name}\` must be a boolean.`,
    });
  };
  const merged = { dms: flag('dms'), mention_threads: flag('mention_threads') };
  if (!merged.dms && !merged.mention_threads) {
    throw invalid({
      field: 'config.modes',
      message:
        'Enable at least one of `modes.dms` and `modes.mention_threads`.',
    });
  }
  return merged;
};

const askApplication = async (token: string): Promise<DiscordAnswer> => {
  try {
    return await askDiscord({
      token,
      method: 'GET',
      path: '/applications/@me',
      timeoutMs: CHECK_TIMEOUT_MS,
    });
  } catch (error) {
    log('askApplication: no answer %o', loggableError(error));
    throw postRefused({ status: null, said: null });
  }
};

/** The application a bot token is of; a token Discord does not vouch for is refused. */
const applicationOf = async (token: string): Promise<string> => {
  const answer = await askApplication(token);
  if (answer.status === 401) {
    throw new DomainError(
      'CHANNEL_CREDENTIALS_REJECTED',
      'Discord rejected this bot token.',
      { field: 'credentials.bot_token' }
    );
  }
  const id = answer.ok ? textAt({ value: answer.body, key: 'id' }) : null;
  if (id) return id;
  throw new DomainError(
    'CHANNEL_PROVIDER_UNAVAILABLE',
    'Discord could not check this bot token.',
    providerMeta({ status: answer.status, said: answer.said })
  );
};

const tokenIn = (credentials: Record<string, unknown>): string => {
  assertKnownKeys({
    bag: credentials,
    known: ['bot_token'],
    field: 'credentials',
  });
  const token = textAt({ value: credentials, key: 'bot_token' });
  if (token) return token;
  throw invalid({
    field: 'credentials.bot_token',
    message: '`credentials.bot_token` is required.',
  });
};

/** The application the body names, which a bot token must then be of. */
const applicationIn = (config: Record<string, unknown>): string | null => {
  assertKnownKeys({
    bag: config,
    known: ['application_id', 'modes'],
    field: 'config',
  });
  if (config.application_id === undefined) return null;
  const { application_id: id } = config;
  if (typeof id === 'string' && id !== '') return id;
  throw invalid({
    field: 'config.application_id',
    message: '`config.application_id` must be a string.',
  });
};

const assertSameApplication = (args: {
  applicationId: string;
  expected: string | null;
}): void => {
  if (args.expected === null || args.expected === args.applicationId) return;
  throw invalid({
    field: 'config.application_id',
    message: `This channel's bot token is of application '${args.applicationId}', not '${args.expected}'.`,
  });
};

const fieldsOf = (args: {
  applicationId: string;
  modes: DiscordModes;
  token: string;
}) => {
  return {
    routingKey: args.applicationId,
    transport: 'socket' as const,
    config: { application_id: args.applicationId, modes: args.modes },
    credentials: { bot_token: args.token },
    credentialsExpireAt: null,
  };
};

export const discordConnection: ChannelDefinition['connection'] = {
  connect: async ({ config, credentials }) => {
    const expected = applicationIn(config);
    const modes = mergedModes({ config, current: DEFAULT_MODES });
    const token = tokenIn(credentials);
    const applicationId = await applicationOf(token);
    assertSameApplication({ applicationId, expected });
    return fieldsOf({ applicationId, modes, token });
  },
  update: async ({ channel, config = {}, credentials }) => {
    const applicationId =
      textAt({ value: channel.config, key: 'application_id' }) ?? '';
    assertSameApplication({ applicationId, expected: applicationIn(config) });
    const modes = mergedModes({ config, current: modesOf(channel.config) });
    const sent = credentials && tokenIn(credentials);
    if (sent) {
      assertSameApplication({
        applicationId: await applicationOf(sent),
        expected: applicationId,
      });
    }
    return fieldsOf({
      applicationId,
      modes,
      token: sent ?? botTokenOf(channel),
    });
  },
  // Discord is told nothing: the socket closes with the channel.
  teardown: async () => {},
  toWire: (config) => {
    return { application_id: config.application_id, modes: modesOf(config) };
  },
  reaches: ({ config, surface }) => {
    const modes = modesOf(config);
    return surface === 'dm' ? modes.dms : modes.mention_threads;
  },
};

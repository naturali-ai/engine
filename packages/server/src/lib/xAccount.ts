import { DomainError } from '../errors';
import type { ConnectedChannel } from './channelDefinition';
import { textAt } from './providerPayload';

/**
 * What an x channel stores, by the names an import fills it under: these are
 * the fields of `config` and `credentials`.
 */

export type XConfig = {
  bot_user_id: string;
  username: string | null;
  /** Null until the bot's chat key is registered. */
  chat_key_version: string | null;
  webhook_id: string | null;
  subscription_id: string | null;
  /** The public half of a generated key, kept until it is registered. */
  pending_public_key: Record<string, unknown> | null;
};

export type XCredentials = {
  bot_token: string;
  consumer_key: string;
  consumer_secret: string;
  /** The bot's exported chat keys, base64: what is written to it is lost without them. */
  chat_private_keys: string;
};

/** The fields a response shows and a write may send back. */
export const X_CONFIG_SHOWN = [
  'bot_user_id',
  'username',
  'chat_key_version',
] as const;

export const X_CREDENTIAL_NAMES = [
  'bot_token',
  'consumer_key',
  'consumer_secret',
  'chat_private_keys',
] as const satisfies readonly (keyof XCredentials)[];

export const invalidXField = (args: {
  field: string;
  message: string;
}): DomainError => {
  return new DomainError('VALIDATION_FAILED', args.message, {
    field: args.field,
  });
};

const storedText = (args: {
  channel: ConnectedChannel;
  bag: 'config' | 'credentials';
  name: string;
}): string => {
  const found = textAt({ value: args.channel[args.bag], key: args.name });
  if (found) return found;
  throw new Error(
    `channel ${args.channel.id} holds no ${args.bag}.${args.name}`
  );
};

/** One stored credential; an import that left it out fails where it is used. */
export const xCredential = (args: {
  channel: ConnectedChannel;
  name: keyof XCredentials;
}): string => {
  return storedText({ ...args, bag: 'credentials' });
};

export const botUserIdOf = (channel: ConnectedChannel): string => {
  return storedText({ channel, bag: 'config', name: 'bot_user_id' });
};

export const chatKeyVersionOf = (channel: ConnectedChannel): string => {
  return storedText({ channel, bag: 'config', name: 'chat_key_version' });
};

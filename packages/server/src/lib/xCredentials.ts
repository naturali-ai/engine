import createDebug from 'debug';

import { DomainError } from '../errors';
import type { ConnectedChannel } from './channelDefinition';
import { loggableError } from './loggableError';
import { providerMeta } from './providerRefusal';
import { xCredential, type XCredentials } from './xAccount';
import { appBearer, getMe, XApiError, type XBudget } from './xApi';

/** What X makes of a channel's credentials, said as the engine's own errors. */

const log = createDebug('naturali-engine:channels');

export const unavailable = (error: unknown): DomainError => {
  log('x: call failed %o', loggableError(error));
  return new DomainError(
    'CHANNEL_PROVIDER_UNAVAILABLE',
    'The X API could not be reached.',
    error instanceof XApiError
      ? providerMeta(error)
      : providerMeta({ status: null, said: null })
  );
};

const rejected = (args: {
  field: keyof XCredentials;
  message: string;
}): DomainError => {
  return new DomainError('CHANNEL_CREDENTIALS_REJECTED', args.message, {
    field: `credentials.${args.field}`,
  });
};

export const readBot = async (args: { token: string; budget: XBudget }) => {
  try {
    return await getMe(args);
  } catch (error) {
    if (!(error instanceof XApiError) || error.status !== 401) {
      throw unavailable(error);
    }
    throw rejected({
      field: 'bot_token',
      message:
        'X rejected this bot token. Copy it again from Chat bots in the X developer portal.',
    });
  }
};

export const mintBearer = async (args: {
  consumerKey: string;
  consumerSecret: string;
  budget: XBudget;
}): Promise<string> => {
  try {
    return await appBearer(args);
  } catch (error) {
    const refused =
      error instanceof XApiError && error.status < 500 && error.status !== 429;
    if (!refused) throw unavailable(error);
    throw rejected({
      field: 'consumer_secret',
      message:
        'X rejected this consumer key and secret. Copy them from Keys and tokens of the app that owns the bot.',
    });
  }
};

export const bearerOf = (args: {
  channel: ConnectedChannel;
  budget: XBudget;
}): Promise<string> => {
  const { budget, channel } = args;
  return mintBearer({
    consumerKey: xCredential({ channel, name: 'consumer_key' }),
    consumerSecret: xCredential({ channel, name: 'consumer_secret' }),
    budget,
  });
};

import { randomInt } from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type {
  ChannelConnectionFields,
  ChannelDefinition,
  ConnectedChannel,
} from './channelDefinition';
import { loggableError } from './loggableError';
import { recordAt, textAt } from './providerPayload';
import { providerMeta } from './providerRefusal';
import {
  callGraph,
  type GraphAnswer,
  graphError,
  type GraphRequest,
  graphWords,
  isRefusal,
} from './whatsappGraph';
import {
  readWhatsappCredentials,
  readWhatsappSettings,
  type WhatsappCredentials,
  type WhatsappSettings,
} from './whatsappSettings';

const log = createDebug('naturali-engine:whatsapp');

/**
 * How long Meta has for everything one connect asks of it: a quota holds its
 * owner's lock and a database connection meanwhile.
 */
const CONNECT_TIMEOUT_MS = 10_000;

const TEARDOWN_TIMEOUT_MS = 10_000;

const refusalMeta = (answer: GraphAnswer | null) => {
  return providerMeta({
    status: answer?.status ?? null,
    said: answer && graphWords(answer),
  });
};

/** `null` where Meta gave no answer to read. */
const unanswered = (answer: GraphAnswer | null): DomainError => {
  return new DomainError(
    'CHANNEL_PROVIDER_UNAVAILABLE',
    'Meta did not answer as it should.',
    refusalMeta(answer)
  );
};

/** What to correct, and why in words of the engine's own. */
type Rejection = { field: string; message: string };

const rejected = (
  args: Rejection & { answer: GraphAnswer | null }
): DomainError => {
  return new DomainError('CHANNEL_CREDENTIALS_REJECTED', args.message, {
    field: args.field,
    ...(args.answer && refusalMeta(args.answer)),
  });
};

type Ask = (args: {
  request: Omit<GraphRequest, 'signal'>;
  /** What a refusal of Meta's means here; `null` where it is Meta's own failure. */
  refused: (answer: GraphAnswer) => Rejection | null;
}) => Promise<Record<string, unknown>>;

/** Asks Meta under one deadline, however many requests it takes. */
const askWithin = (timeoutMs: number): Ask => {
  const signal = AbortSignal.timeout(timeoutMs);
  return async ({ refused, request }) => {
    let answer: GraphAnswer;
    try {
      answer = await callGraph({ ...request, signal });
    } catch (error) {
      log('ask: %s unanswered %o', request.path, loggableError(error));
      throw unanswered(null);
    }
    if (answer.ok) return answer.body;
    const rejection = isRefusal(answer) ? refused(answer) : null;
    throw rejection ? rejected({ ...rejection, answer }) : unanswered(answer);
  };
};

/** Trades a signup's single-use code for the token it stands for. */
const exchangeCode = async (args: {
  ask: Ask;
  code: string;
}): Promise<string> => {
  const appId = process.env.WHATSAPP_APP_ID;
  if (!appId) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'This deployment exchanges no signup `credentials.code`: it has no `WHATSAPP_APP_ID`. The exchanged token is read from `credentials.access_token`.',
      { field: 'credentials.code' }
    );
  }
  const body = await args.ask({
    request: {
      verb: 'GET',
      path: '/oauth/access_token',
      token: null,
      query: {
        client_id: appId,
        client_secret: process.env.WHATSAPP_APP_SECRET ?? '',
        code: args.code,
      },
    },
    refused: (answer) => {
      const { code, type } = graphError(answer);
      // Any other refusal is of the deployment's own app.
      if (type !== 'OAuthException' || code !== '100') return null;
      return {
        field: 'credentials.code',
        message:
          'Meta rejected `code`: it is malformed, expired or already used.',
      };
    },
  });
  const token = textAt({ value: body, key: 'access_token' });
  if (!token) throw unanswered(null);
  return token;
};

type PhoneNumber = {
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  /** Whether it can send through the Cloud API. */
  registered: boolean;
  /** The business account that owns it, where Meta names it. */
  wabaId: string | null;
};

const NUMBER_FIELDS = 'id,display_phone_number,verified_name,platform_type';

const ownerOf = (body: Record<string, unknown>): string | null => {
  const { entities } = recordAt({ value: body, key: 'health_status' });
  const waba = Array.isArray(entities)
    ? entities.find((entity) => {
        return textAt({ value: entity, key: 'entity_type' }) === 'WABA';
      })
    : undefined;
  return textAt({ value: waba, key: 'id' });
};

/** The number read with a token, which is thereby shown to control it. */
const readNumber = async (args: {
  ask: Ask;
  settings: WhatsappSettings;
  token: string;
  tokenField: string;
}): Promise<PhoneNumber> => {
  const { ask, settings, token, tokenField } = args;
  const { phoneNumberId } = settings;
  const notAccessible: Rejection = {
    field: 'config.phone_number_id',
    message: `The token cannot reach phone number ${phoneNumberId}.`,
  };
  const body = await ask({
    request: {
      verb: 'GET',
      path: `/${phoneNumberId}`,
      token,
      query: {
        // A signup names its business account; a pasted token's is asked for.
        fields:
          settings.source === 'byot'
            ? `${NUMBER_FIELDS},health_status`
            : NUMBER_FIELDS,
      },
    },
    refused: (answer) => {
      if (graphError(answer).code !== '190') return notAccessible;
      return {
        field: tokenField,
        message: 'Meta rejected the token: it is invalid, expired or revoked.',
      };
    },
  });
  if (textAt({ value: body, key: 'id' }) !== phoneNumberId) {
    throw rejected({ ...notAccessible, answer: null });
  }
  return {
    displayPhoneNumber: textAt({ value: body, key: 'display_phone_number' }),
    verifiedName: textAt({ value: body, key: 'verified_name' }),
    registered: textAt({ value: body, key: 'platform_type' }) === 'CLOUD_API',
    wabaId: ownerOf(body),
  };
};

/** Has the account's messages sent to the app the token belongs to. */
const subscribe = async (args: {
  ask: Ask;
  wabaId: string;
  token: string;
}): Promise<void> => {
  await args.ask({
    request: {
      verb: 'POST',
      path: `/${args.wabaId}/subscribed_apps`,
      token: args.token,
    },
    refused: () => {
      return {
        field: 'config.waba_id',
        message: `The token cannot subscribe to WhatsApp Business Account ${args.wabaId}: it needs \`whatsapp_business_management\` on it.`,
      };
    },
  });
};

/**
 * Registers a number for the Cloud API, which a signup leaves to the app. A
 * generated PIN becomes its two-step verification and is not kept: the owner
 * resets it in WhatsApp Manager.
 */
const register = async (args: {
  ask: Ask;
  kind: string;
  phoneNumberId: string;
  pin: string | null;
  token: string;
}): Promise<void> => {
  await args.ask({
    request: {
      verb: 'POST',
      path: `/${args.phoneNumberId}/register`,
      token: args.token,
      body: {
        messaging_product: args.kind,
        pin: args.pin ?? String(randomInt(100_000, 1_000_000)),
      },
    },
    refused: () => {
      return {
        field: 'credentials.pin',
        message:
          'Meta did not register the number. One with two-step verification needs its `pin`.',
      };
    },
  });
};

const acquire = async (args: {
  kind: string;
  settings: WhatsappSettings;
  credentials: WhatsappCredentials;
  assertFree: (routingKey: string) => Promise<void>;
}): Promise<ChannelConnectionFields> => {
  const { credentials, kind, settings } = args;
  const { phoneNumberId, source } = settings;
  const ask = askWithin(CONNECT_TIMEOUT_MS);
  let token: string;
  let tokenField = 'credentials.access_token';
  if (credentials.code === null) {
    token = credentials.accessToken;
  } else {
    await args.assertFree(phoneNumberId);
    token = await exchangeCode({ ask, code: credentials.code });
    tokenField = 'credentials.code';
  }
  const number = await readNumber({ ask, settings, token, tokenField });
  // Only once the token is shown to control the number may its sender learn
  // that another channel has it.
  await args.assertFree(phoneNumberId);
  const wabaId = number.wabaId ?? settings.wabaId;
  if (wabaId) await subscribe({ ask, wabaId, token });
  if (source === 'embedded_signup' && !number.registered) {
    await register({ ask, kind, phoneNumberId, pin: credentials.pin, token });
  }
  return {
    routingKey: phoneNumberId,
    transport: 'webhook',
    config: {
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      credential_source: source,
      display_phone_number: number.displayPhoneNumber,
      verified_name: number.verifiedName,
    },
    credentials: { access_token: token },
    credentialsExpireAt: null,
  };
};

/**
 * Drops the app's subscription once no other channel, of any project, is on the
 * account. Only a signup's is the deployment's: a pasted token belongs to an
 * app of its owner's.
 */
const release = async (args: {
  kind: string;
  channel: ConnectedChannel;
}): Promise<void> => {
  const { config, credentials, id } = args.channel;
  const wabaId = textAt({ value: config, key: 'waba_id' });
  const token = textAt({ value: credentials, key: 'access_token' });
  if (config.credential_source !== 'embedded_signup' || !wabaId || !token) {
    return;
  }
  const others = await db.Channel.count({
    where: {
      kind: args.kind,
      config: { waba_id: wabaId },
      publicId: { [Op.ne]: id },
    },
  });
  log('release: channel=%s others=%d', id, others);
  if (others > 0) return;
  await askWithin(TEARDOWN_TIMEOUT_MS)({
    request: { verb: 'DELETE', path: `/${wabaId}/subscribed_apps`, token },
    refused: () => {
      return null;
    },
  });
};

export const whatsappConnection = (
  kind: string
): ChannelDefinition['connection'] => {
  return {
    connect: ({ assertFree, config, credentials }) => {
      const settings = readWhatsappSettings(config);
      return acquire({
        kind,
        settings,
        credentials: readWhatsappCredentials({ settings, credentials }),
        assertFree,
      });
    },
    update: async ({ channel, config, credentials }) => {
      const settings = readWhatsappSettings({ ...channel.config, ...config });
      if (settings.phoneNumberId !== channel.config.phone_number_id) {
        throw new DomainError(
          'VALIDATION_FAILED',
          '`config.phone_number_id` is fixed once a channel is connected.',
          { field: 'config.phone_number_id' }
        );
      }
      return acquire({
        kind,
        settings,
        credentials: readWhatsappCredentials({
          settings,
          credentials: credentials ?? channel.credentials,
        }),
        // The channel itself holds the number.
        assertFree: async () => {},
      });
    },
    teardown: ({ channel }) => {
      return release({ kind, channel });
    },
    reaches: null,
    toWire: (config) => {
      return {
        phone_number_id: config.phone_number_id ?? null,
        waba_id: config.waba_id ?? null,
        credential_source: config.credential_source ?? null,
        display_phone_number: config.display_phone_number ?? null,
        verified_name: config.verified_name ?? null,
      };
    },
  };
};

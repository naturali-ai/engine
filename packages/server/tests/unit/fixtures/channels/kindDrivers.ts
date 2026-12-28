import crypto from 'node:crypto';

import { type DiscordServer, POST_MESSAGE } from './discordServer';
import { DIRECT_CHANNEL_PREFIX } from './discordServerRoutes';
import { SLACK_SIGNING_SECRET, TELEGRAM_WEBHOOK_KEY } from './fixtureKinds';
import { graphApi, metaHeaders } from './graphApi';
import {
  type Eventually,
  type ProviderApi,
  recordAt,
  textAt,
} from './providerPayload';
import { telegramSecretToken } from './telegramChannel';
import { xDriver } from './xDriver';

/** A provider's request to the deployment. */
export type HookRequest = {
  path: string;
  headers: Record<string, string>;
  body: string;
};

/** A message one person writes the channel in their one-to-one conversation. */
export type PersonMessage = {
  /** Names the provider account; one channel connects each. */
  account: number;
  channelId: string;
  person: number;
  text: string;
  /** Names the message and its event: the same one is a redelivery. */
  id: number;
  /** When the person wrote it, in epoch milliseconds; now when absent. */
  sentAt?: number;
  /**
   * Written where others read it, the bot named only where the provider
   * delivers nothing else; for a kind with such a surface.
   */
  exposed?: boolean;
};

const firstSent = new Map<string, number>();

/** The time the provider reports, the same in every redelivery. */
const secondsOf = (message: PersonMessage): number => {
  const name = `${message.account}:${message.person}:${message.id}`;
  const sentAt = firstSent.get(name) ?? message.sentAt ?? Date.now();
  firstSent.set(name, sentAt);
  return Math.floor(sentAt / 1000);
};

/**
 * What a test needs of a kind to drive the shared flow with it. A kind this
 * deployment connects has one (`channelCrash.test.ts`), so the crash tests run
 * for it.
 */
type Driver = {
  kind: string;
  /** What a channel of the account connects with; nothing when absent. */
  config?: (account: number) => Record<string, unknown>;
  credentials: (account: number) => Record<string, unknown>;
  /** Stands in for the provider of a kind this deployment connects. */
  api?: ProviderApi;
  /** The address of a person's one-to-one conversation. */
  identifier: (args: { account: number; person: number }) => string;
  /** What has a `oneshot` post its text, where the kind does not by default. */
  oneshotConfig?: Record<string, unknown>;
  /** The config that has the provider send what others read, where it does not by default. */
  exposedConfig?: Record<string, unknown>;
  /** The provider method that posts an answer. */
  postMethod: string;
  /** Who a posted answer goes to, as `person`, and its text. */
  readPost: (payload: object) => { person: string; text: string };
};

/** The servers a connected kind reaches, which a test starts. */
export type ProviderServers = { discord: DiscordServer };

/** A kind whose provider calls a hook. */
export type WebhookDriver = Driver & {
  message: (args: PersonMessage) => Eventually<HookRequest>;
};

/** A kind whose provider speaks on a socket. */
type SocketDriver = Driver & {
  say: (args: { message: PersonMessage; servers: ProviderServers }) => void;
};

export type KindDriver = WebhookDriver | SocketDriver;

const telegram: WebhookDriver = {
  kind: 'telegram',
  credentials: (account) => {
    return { bot_token: `${account}:secret` };
  },
  identifier: ({ person }) => {
    return `telegram:dm:${person}`;
  },
  message: (message) => {
    const { account, channelId, id, person, text } = message;
    return {
      path: `/hooks/channels/telegram/${channelId}`,
      headers: {
        'x-telegram-bot-api-secret-token': telegramSecretToken({
          webhookKey: TELEGRAM_WEBHOOK_KEY,
          botId: String(account),
        }),
      },
      body: JSON.stringify({
        update_id: id,
        message: {
          message_id: id,
          from: { id: person, is_bot: false, first_name: `Person ${person}` },
          chat: message.exposed
            ? { id: -person, type: 'group' }
            : { id: person, type: 'private' },
          date: secondsOf(message),
          text,
        },
      }),
    };
  },
  postMethod: 'sendMessage',
  readPost: (payload) => {
    return {
      person: textAt({ value: payload, key: 'chat_id' }) ?? '',
      text: textAt({ value: payload, key: 'text' }) ?? '',
    };
  },
};

/** The headers Slack signs a request's body with. */
export const slackHeaders = (body: string): Record<string, string> => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac('sha256', SLACK_SIGNING_SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest('hex');
  return {
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': `v0=${signature}`,
  };
};

const slack: WebhookDriver = {
  kind: 'slack',
  credentials: (account) => {
    return { bot_token: `T${account}*secret*` };
  },
  identifier: ({ account, person }) => {
    return `slack:dm:T${account}:U${person}`;
  },
  message: (message) => {
    const { account, id, person, text } = message;
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: `T${account}`,
      event_id: `Ev${id}`,
      event: {
        ...(message.exposed
          ? { type: 'app_mention', channel: `C${person}` }
          : { type: 'message', channel_type: 'im', channel: `D${person}` }),
        user: `U${person}`,
        text,
        ts: `${secondsOf(message)}.${id}`,
        // One thread per person, so their messages are one conversation.
        thread_ts: `1600000000.${person}`,
      },
    });
    return { path: '/hooks/channels/slack', headers: slackHeaders(body), body };
  },
  postMethod: 'chat.postMessage',
  readPost: (payload) => {
    const channel = textAt({ value: payload, key: 'channel' }) ?? '';
    return {
      person: channel.slice(1),
      text: textAt({ value: payload, key: 'text' }) ?? '',
    };
  },
};

const discord: SocketDriver = {
  kind: 'discord',
  credentials: (account) => {
    return { bot_token: `${account}.secret` };
  },
  identifier: ({ person }) => {
    return `discord:dm:${person}`;
  },
  say: ({ message, servers }) => {
    const { account, id, person, text } = message;
    servers.discord.say(String(account), {
      type: 'MESSAGE_CREATE',
      data: {
        id: String(id),
        ...(message.exposed
          ? { guild_id: '5000', channel_id: `77${id}` }
          : { channel_id: `${DIRECT_CHANNEL_PREFIX}${person}` }),
        type: 0,
        author: { id: String(person), username: `person${person}` },
        content: text,
        timestamp: new Date(message.sentAt ?? Date.now()).toISOString(),
        mentions: [],
        attachments: [],
      },
    });
  },
  oneshotConfig: { discord: { reply: 'mention' } },
  exposedConfig: { modes: { dms: true, mention_threads: true } },
  postMethod: POST_MESSAGE,
  readPost: (payload) => {
    const channel = textAt({ value: payload, key: 'channel_id' }) ?? '';
    return {
      person: channel.slice(DIRECT_CHANNEL_PREFIX.length),
      text: textAt({ value: payload, key: 'content' }) ?? '',
    };
  },
};

/** The body Meta delivers one message of one person's in. */
export const whatsappDelivery = (args: {
  phoneNumberId: string;
  from: string;
  message: Record<string, unknown>;
  name?: string;
}) => {
  const { from, message, name = 'Ana', phoneNumberId } = args;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '104444444444444',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ profile: { name }, wa_id: from }],
              messages: [
                {
                  from,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  ...message,
                },
              ],
            },
          },
        ],
      },
    ],
  };
};

export const phoneNumberIdOf = (account: number): string => {
  return `1099999999${account}`;
};

const whatsapp: WebhookDriver = {
  kind: 'whatsapp',
  config: (account) => {
    return { phone_number_id: phoneNumberIdOf(account) };
  },
  credentials: (account) => {
    return { access_token: `EAAG${account}*secret*` };
  },
  api: graphApi,
  identifier: ({ person }) => {
    return `whatsapp:dm:${person}`;
  },
  message: (message) => {
    const { account, id, person, text } = message;
    const body = JSON.stringify(
      whatsappDelivery({
        phoneNumberId: phoneNumberIdOf(account),
        from: String(person),
        message: {
          id: `wamid.${id}`,
          timestamp: String(secondsOf(message)),
          type: 'text',
          text: { body: text },
        },
      })
    );
    return {
      path: '/hooks/channels/whatsapp',
      headers: metaHeaders(body),
      body,
    };
  },
  postMethod: 'POST messages',
  readPost: (payload) => {
    return {
      person: textAt({ value: payload, key: 'to' }) ?? '',
      text:
        textAt({
          value: recordAt({ value: payload, key: 'text' }),
          key: 'body',
        }) ?? '',
    };
  },
};

/** The kinds a test sends hooks of its own to. */
export const WEBHOOK_DRIVERS: readonly WebhookDriver[] = [
  telegram,
  slack,
  whatsapp,
  xDriver,
];

export const KIND_DRIVERS: readonly KindDriver[] = [
  ...WEBHOOK_DRIVERS,
  discord,
];

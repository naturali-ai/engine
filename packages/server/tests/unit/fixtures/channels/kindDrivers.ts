import crypto from 'node:crypto';

import { sendHook } from './channelFlow';
import { type DiscordServer, POST_MESSAGE } from './discordServer';
import { DIRECT_CHANNEL_PREFIX } from './discordServerRoutes';
import { SLACK_SIGNING_SECRET, TELEGRAM_WEBHOOK_KEY } from './fixtureKinds';
import { textAt } from './providerPayload';
import { telegramSecretToken } from './telegramChannel';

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
};

/**
 * What a test needs of a kind to drive the shared flow with it. A kind this
 * deployment connects has one (`channelCrash.test.ts`), so the crash tests run
 * for it.
 */
export type KindDriver = {
  kind: string;
  credentials: (account: number) => Record<string, unknown>;
  /** The address of a person's one-to-one conversation. */
  identifier: (args: { account: number; person: number }) => string;
  /** Has the provider tell the deployment of it. */
  send: (args: {
    message: PersonMessage;
    servers: ProviderServers;
  }) => PromiseLike<{ status: number }>;
  /** What has a `oneshot` post its text, where the kind does not by default. */
  oneshotConfig?: Record<string, unknown>;
  /** The provider method that posts an answer. */
  postMethod: string;
  /** Who a posted answer goes to, as `person`, and its text. */
  readPost: (payload: object) => { person: string; text: string };
};

/** The servers a connected kind reaches, which a test starts. */
export type ProviderServers = { discord: DiscordServer };

/** A kind whose provider calls a hook. */
export type WebhookDriver = KindDriver & {
  message: (args: PersonMessage) => HookRequest;
};

export const webhookDriver = (
  driver: Omit<WebhookDriver, 'send'>
): WebhookDriver => {
  return {
    ...driver,
    send: ({ message }) => {
      return sendHook(driver.message(message));
    },
  };
};

const telegram = webhookDriver({
  kind: 'telegram',
  credentials: (account) => {
    return { bot_token: `${account}:secret` };
  },
  identifier: ({ person }) => {
    return `telegram:dm:${person}`;
  },
  message: ({ account, channelId, id, person, text }) => {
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
          chat: { id: person, type: 'private' },
          date: 1_700_000_000,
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
});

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

const slack = webhookDriver({
  kind: 'slack',
  credentials: (account) => {
    return { bot_token: `T${account}*secret*` };
  },
  identifier: ({ account, person }) => {
    return `slack:dm:T${account}:U${person}`;
  },
  message: ({ account, id, person, text }) => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: `T${account}`,
      event_id: `Ev${id}`,
      event: {
        type: 'message',
        channel_type: 'im',
        user: `U${person}`,
        text,
        ts: `1700000000.${id}`,
        // One thread per person, so their messages are one conversation.
        thread_ts: `1600000000.${person}`,
        channel: `D${person}`,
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
});

const discord: KindDriver = {
  kind: 'discord',
  credentials: (account) => {
    return { bot_token: `${account}.secret` };
  },
  identifier: ({ person }) => {
    return `discord:dm:${person}`;
  },
  send: async ({ message, servers }) => {
    const { account, id, person, text } = message;
    servers.discord.say(String(account), {
      type: 'MESSAGE_CREATE',
      data: {
        id: String(id),
        channel_id: `${DIRECT_CHANNEL_PREFIX}${person}`,
        type: 0,
        author: { id: String(person), username: `person${person}` },
        content: text,
        mentions: [],
        attachments: [],
      },
    });
    return { status: 200 };
  },
  oneshotConfig: { discord: { reply: 'mention' } },
  postMethod: POST_MESSAGE,
  readPost: (payload) => {
    const channel = textAt({ value: payload, key: 'channel_id' }) ?? '';
    return {
      person: channel.slice(DIRECT_CHANNEL_PREFIX.length),
      text: textAt({ value: payload, key: 'content' }) ?? '',
    };
  },
};

/** The kinds a test sends hooks of its own to. */
export const WEBHOOK_DRIVERS: readonly WebhookDriver[] = [telegram, slack];

export const KIND_DRIVERS: readonly KindDriver[] = [
  ...WEBHOOK_DRIVERS,
  discord,
];

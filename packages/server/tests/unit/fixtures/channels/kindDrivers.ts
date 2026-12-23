import crypto from 'node:crypto';

import { SLACK_SIGNING_SECRET, TELEGRAM_WEBHOOK_KEY } from './fixtureKinds';
import { textAt } from './providerPayload';
import { telegramSecretToken } from './telegramChannel';
import { xDriver } from './xDriver';

/** A provider's request to the deployment. */
export type HookRequest = {
  path: string;
  headers: Record<string, string>;
  body: string;
};

type Eventually<T> = T | Promise<T>;

/** A provider's own HTTP API, for a kind that calls it by URL. */
export type ProviderApi = {
  /** The settings that point the kind at the API, read by every process. */
  env: (url: string) => Record<string, string>;
  /** Names a request, says what a test sees of it, and answers it once taken. */
  read: (request: {
    method: string;
    path: string;
    authorization: string;
    raw: string;
  }) => Promise<{
    method: string;
    payload: object;
    answer: () => Eventually<{
      status: number;
      body: object;
      headers?: Record<string, string>;
    }>;
  }>;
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
  message: (args: PersonMessage) => Eventually<HookRequest>;
  /** The provider method that posts an answer. */
  postMethod: string;
  /** Who a posted answer goes to, as `person`, and its text. */
  readPost: (payload: object) => { person: string; text: string };
  /** Absent for a fixture kind, whose provider the test hands it. */
  api?: ProviderApi;
};

const telegram: KindDriver = {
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

const slack: KindDriver = {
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
};

export const KIND_DRIVERS: readonly KindDriver[] = [telegram, slack, xDriver];

import crypto from 'node:crypto';

import type { KindDriver } from './kindDrivers';
import {
  fakeX,
  textOfPost,
  xCredentials,
  xMethodOf,
  xRequestOf,
} from './xProvider';

/** The header X signs a delivery with. */
export const xSignature = (args: { botId: string; body: string }): string => {
  const digest = crypto
    .createHmac('sha256', xCredentials(args.botId).consumer_secret)
    .update(args.body)
    .digest('base64');
  return `sha256=${digest}`;
};

/** A signed delivery of the channel's bot. */
export const xDelivery = (args: {
  botId: string;
  channelId: string;
  payload: object;
  data?: object;
}) => {
  const body = JSON.stringify({
    data: {
      event_type: 'chat.received',
      event_uuid: crypto.randomUUID(),
      payload: args.payload,
      ...args.data,
    },
  });
  return {
    path: `/hooks/channels/x/${args.channelId}`,
    headers: {
      'x-twitter-webhooks-signature': xSignature({ botId: args.botId, body }),
    },
    body,
  };
};

/** Each message is encrypted once: a redelivery carries the same event. */
const written = new Map<string, string>();

export const xDriver: KindDriver = {
  kind: 'x',
  credentials: (account) => {
    return xCredentials(String(account));
  },
  identifier: ({ person }) => {
    return `x:dm:${person}`;
  },
  message: async ({ account, channelId, id, person, text }) => {
    const botId = String(account);
    const known = await fakeX.personOf({ botId, person: String(person) });
    const name = `${account}:${person}:${id}`;
    const event = written.get(name) ?? known.encrypt(text);
    written.set(name, event);
    return xDelivery({
      botId,
      channelId,
      payload: {
        conversation_id: known.conversationId,
        sender_id: String(person),
        encoded_event: event,
        conversation_key_change_event: known.keyChange,
      },
    });
  },
  postMethod: 'POST /2/chat/conversations/{id}/messages',
  readPost: textOfPost,
  api: {
    env: (url) => {
      return {
        CHANNEL_X_API_BASE_URL: url,
        NATURALI_ENGINE_BASE_URL: 'https://engine.example.com',
      };
    },
    read: async (received) => {
      const request = xRequestOf(received);
      return {
        method: xMethodOf(request),
        payload: await fakeX.describe(request),
        answer: () => {
          return fakeX.answer(request);
        },
      };
    },
  },
};

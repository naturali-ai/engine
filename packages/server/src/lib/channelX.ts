import type { Event } from '@xdevplatform/chat-xdk-server';
import createDebug from 'debug';

import type {
  ChannelDefinition,
  ChannelSurface,
  ChannelTransport,
  InboundMedia,
  InboundMessage,
} from './channelDefinition';
import { postRefused } from './channelPost';
import { X_CONFIG_SHOWN, xCredential } from './channelXAccount';
import {
  acceptMessageRequest,
  isSignedByX,
  sendChatMessage,
  textIn,
  XApiError,
  xBudget,
  xSignature,
} from './channelXApi';
import {
  conversationWith,
  decryptMessage,
  encryptMessage,
} from './channelXChat';
import { connectX, updateX } from './channelXConnection';
import { provisionX, teardownX } from './channelXProvisioning';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';
import { stableDigest } from './stableDigest';

/**
 * X Chat: end-to-end encrypted direct messages to a bot account. The channel
 * holds the bot's keys, and its own webhook at X.
 */

const log = createDebug('naturali-engine:channel-flow');

/** Bounds every call one event or one answer makes, inside its lease. */
const MESSAGE_BUDGET_MS = 30_000;

const bagIn = (value: unknown, key: string): Record<string, unknown> => {
  const found = isPlainObject(value) ? value[key] : undefined;
  return isPlainObject(found) ? found : {};
};

const jsonOf = (body: Buffer): unknown => {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
};

/** What a delivery carries of a message; `null` for any other event. */
const messageIn = (args: { data: Record<string, unknown>; bot: unknown }) => {
  const { bot, data } = args;
  const payload = bagIn(data, 'payload');
  const conversation = textIn(payload, 'conversation_id');
  const sender = textIn(payload, 'sender_id');
  const encodedEvent = textIn(payload, 'encoded_event');
  if (data.event_type !== 'chat.received' || data.test === true) return null;
  if (!conversation || !encodedEvent || !sender || sender === bot) return null;
  return {
    conversation,
    encodedEvent,
    raw: {
      conversation_id: conversation,
      sender_id: sender,
      encoded_event: encodedEvent,
      conversation_key_change_event: textIn(
        payload,
        'conversation_key_change_event'
      ),
    },
  };
};

const receive: Extract<ChannelTransport, { type: 'webhook' }>['receive'] = ({
  channel,
  request,
}) => {
  const consumerSecret = textIn(channel?.credentials, 'consumer_secret');
  if (!channel || !consumerSecret) return { type: 'rejected', status: 401 };
  if (request.method === 'GET') {
    const challenge = request.query.crc_token;
    if (!challenge) return { type: 'rejected', status: 400 };
    return {
      type: 'reply',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        response_token: xSignature({ consumerSecret, data: challenge }),
      }),
    };
  }
  const { body, headers } = request;
  const header = headers['x-twitter-webhooks-signature'];
  if (!isSignedByX({ consumerSecret, body, header })) {
    return { type: 'rejected', status: 401 };
  }
  const bot = textIn(channel.config, 'bot_user_id');
  const message = messageIn({ data: bagIn(jsonOf(body), 'data'), bot });
  if (!message || !bot) return { type: 'events', events: [] };
  return {
    type: 'events',
    events: [
      {
        routingKey: bot,
        // The event itself, whose message id is inside the encryption's envelope.
        dedupeKey: stableDigest(message.encodedEvent),
        orderKey: message.conversation,
        raw: message.raw,
      },
    ],
  };
};

/** Throws what the delivery worker resends or gives up on, by X's answer. */
const refusedByX = (error: unknown): never => {
  if (!(error instanceof XApiError)) throw error;
  throw postRefused({
    status: error.status,
    retryAfterMs: error.retryAfterMs,
    rateLimitResetMs:
      error.resetAt === null ? null : error.resetAt - Date.now(),
  });
};

const dm: ChannelSurface = {
  name: 'dm',
  title: 'Direct message',
  audience: 'one',
  place: { prefix: 'dm', pattern: /^\d+$/ },
  conversation: { by: 'place' },
  // Encrypted here, so what is stored is unreadable, and its id is the
  // message's own in every resend.
  prepare: async ({ channel, target, text }) => {
    const message = await encryptMessage({
      channel,
      person: target.place,
      text,
      budget: xBudget(MESSAGE_BUDGET_MS),
    }).catch(refusedByX);
    return [{ person: target.place, message }];
  },
  post: async ({ channel, payload }) => {
    const message = bagIn(payload, 'message');
    await sendChatMessage({
      token: xCredential({ channel, name: 'bot_token' }),
      conversationId: conversationWith({
        channel,
        person: textIn(payload, 'person') ?? '',
      }),
      message,
      budget: xBudget(MESSAGE_BUDGET_MS),
    }).catch(refusedByX);
    return { messageId: textIn(message, 'message_id') };
  },
};

/** No surface downloads it, so the person is asked to write instead. */
const unreadMedia = (_attachment: unknown, index: number): InboundMedia => {
  return {
    id: String(index),
    contentType: 'application/octet-stream',
    filename: null,
  };
};

/** `null` for a reaction, an edit or a read mark, which say nothing. */
const messageOf = (args: {
  event: Event;
  person: string;
}): InboundMessage | null => {
  const { event, person } = args;
  const text = event.content?.text ?? '';
  const attachments = event.attachments ?? [];
  if (!event.id || (text === '' && attachments.length === 0)) return null;
  return {
    type: 'message',
    surface: dm.name,
    place: person,
    thread: '',
    messageId: event.id,
    author: { id: person, displayName: null },
    addressedToBot: true,
    text,
    quotedText: null,
    // Text is answered without what is attached to it.
    media: text === '' ? attachments.map(unreadMedia) : [],
    attributes: {},
  };
};

const parse: ChannelDefinition['parse'] = async ({ channel, raw }) => {
  const person = textIn(raw, 'sender_id');
  const encodedEvent = textIn(raw, 'encoded_event');
  if (!person || !encodedEvent) return null;
  const budget = xBudget(MESSAGE_BUDGET_MS);
  const read = await decryptMessage({
    channel,
    person,
    encodedEvent,
    keyChange: textIn(raw, 'conversation_key_change_event'),
    budget,
  });
  if ('refused' in read) {
    log('x: channel=%s unreadable event: %s', channel.id, read.refused);
    return null;
  }
  const conversationId = conversationWith({ channel, person });
  const message = messageOf({ event: read.event, person });
  if (!message || read.event.conversationId !== conversationId) return null;
  // A first message is a request, answered only once accepted; X refuses to
  // accept one that already is.
  await acceptMessageRequest({
    token: xCredential({ channel, name: 'bot_token' }),
    conversationId,
    budget,
  }).catch((error: unknown) => {
    log('x: channel=%s accept %o', channel.id, loggableError(error));
  });
  return message;
};

export const xChannel: ChannelDefinition = {
  kind: 'x',
  title: 'X',
  textLimit: 10_000,
  formatting: 'plain',
  surfaces: [dm],
  predicates: [],
  configKeys: [],
  transports: [{ type: 'webhook', url: 'channel', receive }],
  parse,
  connection: {
    connect: (args) => {
      return connectX({ ...args, kind: xChannel.kind });
    },
    update: updateX,
    provision: (args) => {
      return provisionX({ ...args, kind: xChannel.kind });
    },
    teardown: (args) => {
      return teardownX({ ...args, kind: xChannel.kind });
    },
    toWire: (config) => {
      return Object.fromEntries(
        X_CONFIG_SHOWN.map((name) => {
          return [name, config[name] ?? null];
        })
      );
    },
  },
};

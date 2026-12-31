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
import { loggableError } from './loggableError';
import { lastCharacters } from './maskedContact';
import { recordAt, textAt } from './providerPayload';
import { stableDigest } from './stableDigest';
import { X_CONFIG_SHOWN, xCredential } from './xAccount';
import {
  acceptMessageRequest,
  isSignedByX,
  sendChatMessage,
  XApiError,
  xBudget,
  xSignature,
} from './xApi';
import { conversationWith, decryptMessage, encryptMessage } from './xChat';
import { connectX, updateX } from './xConnection';
import { provisionX, teardownX, xWebhookPrefix } from './xProvisioning';

/**
 * X Chat: end-to-end encrypted direct messages to a bot account. The channel
 * holds the bot's keys, and its own webhook at X.
 */

const log = createDebug('naturali-engine:channel-flow');

/** Bounds the calls to read an event, to encrypt or to send: two fit in a lease. */
const MESSAGE_BUDGET_MS = 20_000;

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
  const payload = recordAt({ value: data, key: 'payload' });
  const conversation = textAt({ value: payload, key: 'conversation_id' });
  const sender = textAt({ value: payload, key: 'sender_id' });
  const encodedEvent = textAt({ value: payload, key: 'encoded_event' });
  if (data.event_type !== 'chat.received' || data.test === true) return null;
  if (!conversation || !encodedEvent || !sender || sender === bot) return null;
  return {
    conversation,
    encodedEvent,
    raw: {
      conversation_id: conversation,
      sender_id: sender,
      encoded_event: encodedEvent,
      conversation_key_change_event: textAt({
        value: payload,
        key: 'conversation_key_change_event',
      }),
    },
  };
};

const receive: Extract<ChannelTransport, { type: 'webhook' }>['receive'] = ({
  channel,
  request,
}) => {
  const consumerSecret = textAt({
    value: channel?.credentials,
    key: 'consumer_secret',
  });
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
  const bot = textAt({ value: channel.config, key: 'bot_user_id' });
  const message = messageIn({
    data: recordAt({ value: jsonOf(body), key: 'data' }),
    bot,
  });
  if (!message || !bot) return { type: 'events', events: [], undelivered: [] };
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
    undelivered: [],
  };
};

/** Throws what the delivery worker resends or gives up on, by X's answer. */
const refusedByX = (error: unknown): never => {
  if (!(error instanceof XApiError)) throw error;
  throw postRefused({
    status: error.status,
    said: error.said,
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
    const message = recordAt({ value: payload, key: 'message' });
    await sendChatMessage({
      token: xCredential({ channel, name: 'bot_token' }),
      conversationId: conversationWith({
        channel,
        person: textAt({ value: payload, key: 'person' }) ?? '',
      }),
      message,
      budget: xBudget(MESSAGE_BUDGET_MS),
    }).catch(refusedByX);
    return { messageId: textAt({ value: message, key: 'message_id' }) };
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
    sentAt: event.createdAtMsec ?? null,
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
  const person = textAt({ value: raw, key: 'sender_id' });
  const encodedEvent = textAt({ value: raw, key: 'encoded_event' });
  if (!person || !encodedEvent) return null;
  const budget = xBudget(MESSAGE_BUDGET_MS);
  const read = await decryptMessage({
    channel,
    person,
    encodedEvent,
    keyChange: textAt({ value: raw, key: 'conversation_key_change_event' }),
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
  isAvailable: () => {
    return xWebhookPrefix(xChannel.kind) !== null;
  },
  textLimit: 10_000,
  formatting: 'plain',
  surfaces: [dm],
  predicates: [],
  configKeys: [],
  transports: [{ type: 'webhook', url: 'channel', receive }],
  parse,
  composeUrl: null,
  maskContact: lastCharacters,
  connection: {
    connect: connectX,
    update: updateX,
    provision: (args) => {
      return provisionX({ ...args, kind: xChannel.kind });
    },
    teardown: (args) => {
      return teardownX({ ...args, kind: xChannel.kind });
    },
    reaches: null,
    toWire: (config) => {
      return Object.fromEntries(
        X_CONFIG_SHOWN.map((name) => {
          return [name, config[name] ?? null];
        })
      );
    },
  },
};

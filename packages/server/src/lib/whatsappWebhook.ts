import { safeEqual, verifyWebhookSignature } from '@ttoss/auth-core';

import type {
  ChannelTransport,
  InboundMedia,
  InboundMessage,
  UndeliveredPost,
  WebhookEvent,
  WebhookOutcome,
  WebhookRequest,
} from './channelDefinition';
import { listAt, recordAt, secondsAt, textAt } from './providerPayload';
import { graphWords } from './whatsappGraph';

/**
 * The bytes Meta signs: the body with every non-ASCII UTF-16 unit as a
 * lowercase `\uXXXX`, while the wire carries UTF-8.
 */
const signedForm = (body: Buffer): string => {
  return body.toString('utf8').replace(/[\u0080-\uffff]/g, (unit) => {
    return `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
};

/** Meta's check of the URL, answered to who knows the verify token. */
const challenged = ({ query }: WebhookRequest): WebhookOutcome => {
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;
  const known =
    Boolean(expected) &&
    query['hub.mode'] === 'subscribe' &&
    safeEqual({
      expected: expected ?? '',
      presented: query['hub.verify_token'],
    });
  return known
    ? { type: 'reply', status: 200, body: query['hub.challenge'] ?? '' }
    : { type: 'rejected', status: 403 };
};

/** The `value` of each change a delivery carries. */
const valuesOf = (delivery: unknown): Record<string, unknown>[] => {
  return listAt({ value: delivery, key: 'entry' })
    .flatMap((entry) => {
      return listAt({ value: entry, key: 'changes' });
    })
    .map((change) => {
      return recordAt({ value: change, key: 'value' });
    });
};

const routingKeyOf = (value: unknown): string | null => {
  const metadata = recordAt({ value, key: 'metadata' });
  return textAt({ value: metadata, key: 'phone_number_id' });
};

/** One event per message; a status callback carries none. */
const eventsOf = (values: unknown[]): WebhookEvent[] => {
  return values.flatMap((value) => {
    const routingKey = routingKeyOf(value);
    return listAt({ value, key: 'messages' }).flatMap((message) => {
      const from = textAt({ value: message, key: 'from' });
      const id = textAt({ value: message, key: 'id' });
      if (!routingKey || !from || !id) return [];
      const contact = listAt({ value, key: 'contacts' }).find((candidate) => {
        return textAt({ value: candidate, key: 'wa_id' }) === from;
      });
      const raw = { message, contact };
      return [{ routingKey, dedupeKey: id, orderKey: from, raw }];
    });
  });
};

/** A `failed` status; `sent`, `delivered` and `read` say nothing to act on. */
const undeliveredOf = (values: unknown[]): UndeliveredPost[] => {
  return values.flatMap((value) => {
    const routingKey = routingKeyOf(value);
    return listAt({ value, key: 'statuses' }).flatMap((status) => {
      const messageId = textAt({ value: status, key: 'id' });
      const failed = textAt({ value: status, key: 'status' }) === 'failed';
      if (!routingKey || !messageId || !failed) return [];
      const [error] = listAt({ value: status, key: 'errors' });
      const said = graphWords({ body: { error }, token: null });
      return [{ routingKey, messageId, said }];
    });
  });
};

const received = ({ body, headers }: WebhookRequest): WebhookOutcome => {
  const signed = verifyWebhookSignature({
    payload: signedForm(body),
    secret: process.env.WHATSAPP_APP_SECRET ?? '',
    signature: headers['x-hub-signature-256'] ?? '',
  });
  if (!signed) return { type: 'rejected', status: 401 };
  let delivery: unknown;
  try {
    delivery = JSON.parse(body.toString('utf8'));
  } catch {
    return { type: 'rejected', status: 400 };
  }
  const values = valuesOf(delivery);
  return {
    type: 'events',
    events: eventsOf(values),
    undelivered: undeliveredOf(values),
  };
};

/** The platform app's one URL, where every channel's messages arrive. */
export const whatsappWebhook: ChannelTransport = {
  type: 'webhook',
  url: 'app',
  receive: ({ request }) => {
    return request.method === 'GET' ? challenged(request) : received(request);
  },
};

const READABLE_TYPES = ['audio', 'image', 'document'];

/** What a contact sends expecting an answer, and no conversion reads. */
const UNREADABLE_TYPES = ['video', 'sticker', 'location', 'contacts'];

const UNREADABLE_CONTENT = 'application/octet-stream';

const mediaOf = (args: { type: string; message: unknown }): InboundMedia[] => {
  const { message, type } = args;
  const readable = READABLE_TYPES.includes(type);
  if (!readable && !UNREADABLE_TYPES.includes(type)) return [];
  const value = recordAt({ value: message, key: type });
  const id = textAt({ value, key: 'id' }) ?? '';
  const contentType =
    readable && id ? textAt({ value, key: 'mime_type' }) : null;
  return [
    {
      id,
      contentType: contentType ?? UNREADABLE_CONTENT,
      filename: textAt({ value, key: 'filename' }),
    },
  ];
};

/** The body, the tapped button or list row, or the media's caption. */
const textOf = (args: { type: string; message: unknown }): string => {
  const { message, type } = args;
  const interactive = recordAt({ value: message, key: 'interactive' });
  const texts = [
    { value: recordAt({ value: message, key: 'text' }), key: 'body' },
    { value: recordAt({ value: message, key: 'button' }), key: 'text' },
    {
      value: recordAt({ value: interactive, key: 'button_reply' }),
      key: 'title',
    },
    {
      value: recordAt({ value: interactive, key: 'list_reply' }),
      key: 'title',
    },
    { value: recordAt({ value: message, key: type }), key: 'caption' },
  ];
  return texts.map(textAt).find(Boolean) ?? '';
};

/** The message of a stored event; `null` for one with nothing to answer. */
export const parseWhatsappMessage = ({
  raw,
}: {
  raw: object;
}): InboundMessage | null => {
  const message = recordAt({ value: raw, key: 'message' });
  const contact = recordAt({ value: raw, key: 'contact' });
  const type = textAt({ value: message, key: 'type' }) ?? 'text';
  const from = textAt({ value: message, key: 'from' }) ?? '';
  const text = textOf({ type, message });
  const media = mediaOf({ type, message });
  if (!text && media.length === 0) return null;
  return {
    type: 'message',
    surface: 'dm',
    place: from,
    thread: '',
    messageId: textAt({ value: message, key: 'id' }) ?? '',
    sentAt: secondsAt({ value: message, key: 'timestamp' }),
    author: {
      id: from,
      displayName: textAt({
        value: recordAt({ value: contact, key: 'profile' }),
        key: 'name',
      }),
    },
    addressedToBot: true,
    text,
    quotedText: null,
    media,
    attributes: {},
  };
};

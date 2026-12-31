import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { DomainError } from '../errors';
import type { Answer, DeliveryPayload } from './channelAnswers';
import type {
  AnswerCitation,
  ChannelDefinition,
  ChannelSurface,
  ConnectedChannel,
} from './channelDefinition';
import { emitChannelEvent } from './channelEvents';
import { formatAnswer } from './channelFormatting';
import {
  isFinalRefusal,
  postFailure,
  postRefused,
  resendDelayMs,
} from './channelPost';
import { undeliveredQueue } from './channelQueueNames';
import {
  channelIncludes,
  type ChannelRow,
  connectedChannel,
  definitionOf,
} from './channelRecords';
import { sessionIdOf } from './channelTurnEvents';
import { surfaceNamed } from './channelTurnRecord';
import type { Citation } from './citationVerification';
import type { Transaction } from './dbTransaction';
import { isPlainObject } from './plainObject';
import type { ProviderWords } from './providerRefusal';
import { enqueue, kickQueue, type QueueItem } from './queue';
import { stableDigest } from './stableDigest';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';

/**
 * The one place a channel posts to its provider. An answer is stored with the
 * message it carries, turned into the provider's requests, stored again as
 * them, and only then posted one by one: a crash between a post and its record
 * sends that request again, never none.
 */

const log = createDebug('naturali-engine:channel-flow');

type DeliveryRow = InstanceType<(typeof db)['ChannelDelivery']> & {
  channel: ChannelRow;
};

type Delivery = {
  row: DeliveryRow;
  definition: ChannelDefinition;
  surface: ChannelSurface;
  connected: ConnectedChannel;
};

const isDeliveryPayload = (value: object): value is DeliveryPayload => {
  return 'type' in value;
};

const deliveryIncludes = () => {
  return [
    { model: db.Channel, as: 'channel', include: channelIncludes() },
    { model: db.Address, as: 'address' },
    { model: db.ChannelConversation, as: 'channelConversation' },
  ];
};

const findDelivery = async (item: QueueItem): Promise<Delivery | null> => {
  const row = (await db.ChannelDelivery.findOne({
    where: { id: Number(item.payload.delivery_id), status: 'pending' },
    include: deliveryIncludes(),
  })) as DeliveryRow | null;
  if (!row) return null;
  const definition = definitionOf(row.channel);
  return {
    row,
    definition,
    surface: surfaceNamed({ definition, name: row.surface }),
    connected: connectedChannel(row.channel),
  };
};

/** The display name of what a citation rests on; `null` for a source gone. */
const sourceNameOf = async (citation: Citation): Promise<string | null> => {
  if (citation.document_id) {
    const document = await db.Document.findOne({
      where: { publicId: citation.document_id },
      include: [{ model: db.File, as: 'file', attributes: ['filename'] }],
    });
    return document?.title || document?.file?.filename || null;
  }
  if (!citation.file_id) return null;
  const file = await db.File.findOne({
    where: { publicId: citation.file_id },
    attributes: ['filename'],
  });
  return file?.filename ?? null;
};

const namedCitations = async (
  citations: Citation[]
): Promise<AnswerCitation[]> => {
  const named = await Promise.all(
    citations.map(async (citation) => {
      const sourceName = await sourceNameOf(citation);
      if (!sourceName) return [];
      return [
        {
          ...citation.answer_span,
          sourceName,
          page: citation.page,
          pageEnd: citation.page_end,
        },
      ];
    })
  );
  return named.flat();
};

type AnswerPayload = Extract<DeliveryPayload, { type: 'answer' }>;
type TextContent = Extract<Answer['content'], { type: 'text' }>;

/** The provider requests of an answer, one part of its text after the other. */
const requestsOf = async (
  args: Delivery & { payload: AnswerPayload; content: TextContent }
): Promise<object[]> => {
  const { connected, content, definition, payload, surface } = args;
  const text = definition.render
    ? definition.render({
        text: content.text,
        citations: await namedCitations(content.citations),
      })
    : content.text;
  const requests: object[] = [];
  const parts = formatAnswer({
    text,
    formatting: definition.formatting,
    limit: definition.textLimit,
  });
  for (const [index, part] of parts.entries()) {
    requests.push(
      ...(await surface.prepare({
        channel: connected,
        target: payload.target,
        text: part,
        part: index,
        answers: payload.answers,
      }))
    );
  }
  return requests;
};

/** Stable over resends, and short enough for any provider's key. */
const idempotencyKeyOf = (args: { row: DeliveryRow; part: number }): string => {
  const { part, row } = args;
  return stableDigest([row.channel.publicId, row.messageKey, part]).slice(
    0,
    24
  );
};

type DeliveryStatus = 'pending' | 'sent';

const settle = async (args: {
  row: DeliveryRow;
  from: readonly DeliveryStatus[];
  status: 'sent' | 'failed';
  error: StoredError | null;
  transaction?: Transaction;
}): Promise<number> => {
  const { error, from, row, status, transaction } = args;
  const [settled] = await db.ChannelDelivery.update(
    { status, error, payload: null },
    { where: { id: row.id as number, status: [...from] }, transaction }
  );
  return settled;
};

const deliver = async (delivery: Delivery): Promise<void> => {
  const { connected, row, surface } = delivery;
  let payload =
    row.payload !== null && isDeliveryPayload(row.payload) ? row.payload : null;
  if (!payload) throw new Error('a pending delivery holds no answer');
  if (payload.type === 'answer') {
    const { content } = payload;
    if (content.type === 'reaction') {
      await surface.react?.({
        channel: connected,
        message: content.message,
        emoji: content.emoji,
      });
      return;
    }
    const requests = await requestsOf({ ...delivery, payload, content });
    payload = { type: 'requests', requests, sent: 0 };
    await row.update({ payload });
  }
  const { requests } = payload;
  const posted = [...row.providerMessageIds];
  for (let part = payload.sent; part < requests.length; part += 1) {
    const { messageId } = await surface.post({
      channel: connected,
      payload: requests[part],
      idempotencyKey: idempotencyKeyOf({ row, part }),
    });
    if (messageId !== null) posted.push(messageId);
    await db.ChannelDelivery.update(
      {
        payload: { type: 'requests', requests, sent: part + 1 },
        providerMessageIds: posted,
      },
      { where: { id: row.id as number, status: 'pending' } }
    );
  }
};

/**
 * Records an answer that never reached the contact, and announces it.
 * `attempts` is `null` where the provider took it and then reported it failed.
 */
const failDelivery = async (args: {
  row: DeliveryRow;
  from: readonly DeliveryStatus[];
  attempts: number | null;
  error: StoredError;
}): Promise<void> => {
  const { attempts, error, from, row } = args;
  log(
    'failDelivery: delivery=%d attempts=%s code=%s',
    row.id,
    attempts,
    error.code
  );
  const facts = {
    surface: row.surface,
    address_id: row.address?.publicId ?? null,
    session_id: await sessionIdOf(row.channelConversation?.sessionId),
    message_id: row.answersMessageId,
    attempts,
    error,
  };
  await db.sequelize.transaction(async (transaction) => {
    const settled = await settle({
      row,
      from,
      status: 'failed',
      error,
      transaction,
    });
    if (settled === 0) return;
    await emitChannelEvent({
      type: 'channels.delivery_failed',
      channel: row.channel,
      facts,
      transaction,
    });
  });
};

const storedPostError = (error: DomainError): StoredError => {
  return toStoredError({
    error,
    opaque: INTERNAL_FAILURE,
    label: 'channel delivery',
  });
};

/** Posts one answer. A refusal worth another attempt is thrown to the queue. */
export const handleDelivery = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const { item } = args;
  const delivery = await findDelivery(item);
  if (!delivery) return;
  const { row } = delivery;
  log('handleDelivery: delivery=%d failures=%d', row.id, item.failures);
  try {
    await deliver(delivery);
  } catch (error_) {
    const error = postFailure(error_);
    if (!isFinalRefusal(error)) throw error;
    await failDelivery({
      row,
      from: ['pending'],
      attempts: item.failures + 1,
      error: storedPostError(error),
    });
    return;
  }
  await settle({ row, from: ['pending'], status: 'sent', error: null });
};

export const handleDeliveryFailed = async (args: {
  item: QueueItem;
  error: StoredError;
}): Promise<void> => {
  const delivery = await findDelivery(args.item);
  if (!delivery) return;
  await failDelivery({
    row: delivery.row,
    from: ['pending'],
    attempts: args.item.failures,
    error: args.error,
  });
};

/**
 * Records a provider's report that a message it took was not delivered, for
 * {@link handleUndelivered} to fail the answer that posted it.
 */
export const reportUndelivered = async (args: {
  channel: Pick<ChannelRow, 'id'>;
  messageId: string;
  said: ProviderWords;
}): Promise<void> => {
  const { channel, messageId, said } = args;
  await enqueue({
    queue: undeliveredQueue,
    payload: { channel_id: channel.id as number, message_id: messageId, said },
    dedupeKey: `${channel.id}:${messageId}`,
  });
  kickQueue({ queue: undeliveredQueue });
};

const undeliveredOf = (item: QueueItem) => {
  const { channel_id, message_id, said } = item.payload;
  if (typeof channel_id !== 'number' || typeof message_id !== 'string') {
    throw new Error('an undelivered report names no channel and message');
  }
  const words = isPlainObject(said) ? said : {};
  const text = (value: unknown) => {
    return typeof value === 'string' ? value : null;
  };
  return {
    channelId: channel_id,
    messageId: message_id,
    said: { code: text(words.code), message: text(words.message) },
  };
};

/**
 * Fails the answer that posted the reported message. One naming no message of
 * the channel changes nothing once no answer of the channel is posting: an
 * answer records each message id before it leaves `pending`.
 */
export const handleUndelivered = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const { channelId, messageId, said } = undeliveredOf(args.item);
  const posting = await db.ChannelDelivery.count({
    where: { channelId, status: 'pending' },
  });
  const row = (await db.ChannelDelivery.findOne({
    where: {
      channelId,
      providerMessageIds: { [Op.contains]: [messageId] },
      status: ['pending', 'sent'],
    },
    include: deliveryIncludes(),
  })) as DeliveryRow | null;
  if (!row) {
    if (posting > 0)
      throw new Error('the reported message is not recorded yet');
    return;
  }
  await failDelivery({
    row,
    from: ['pending', 'sent'],
    attempts: null,
    error: storedPostError(postRefused({ status: null, said, final: true })),
  });
};

export const handleUndeliveredFailed = async (args: {
  item: QueueItem;
}): Promise<void> => {
  log('handleUndelivered: no answer posted item=%s', args.item.publicId);
};

export const deliveryRetryDelayMs = resendDelayMs;

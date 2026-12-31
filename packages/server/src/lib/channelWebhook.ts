import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import type {
  ChannelTransport,
  UndeliveredPost,
  WebhookEvent,
  WebhookRequest,
} from './channelDefinition';
import { reportUndelivered } from './channelDeliveries';
import { acceptInbound } from './channelInbound';
import {
  channelRecords,
  type ChannelRow,
  connectedChannel,
} from './channelRecords';
import { listChannelDefinitions } from './channelRegistry';

const log = createDebug('naturali-engine:channel-flow');

type Webhook = Extract<ChannelTransport, { type: 'webhook' }>;

const webhookOf = (args: {
  kind: string;
  url: Webhook['url'];
}): Webhook | null => {
  const definition = listChannelDefinitions().find(({ kind }) => {
    return kind === args.kind;
  });
  const transport = definition?.transports.find(
    (candidate): candidate is Webhook => {
      return candidate.type === 'webhook' && candidate.url === args.url;
    }
  );
  return transport ?? null;
};

/** The channel a `channel` URL names, of the URL's own kind. */
const channelOfUrl = async (args: {
  kind: string;
  channelId: string | null;
}): Promise<ChannelRow | null> => {
  if (args.channelId === null) return null;
  const channel = await channelRecords.getByPublicId({ id: args.channelId });
  if (channel.kind === args.kind) return channel;
  throw notFound({ noun: 'Channel', id: args.channelId });
};

/** Acts on what concerns an active channel; anything else is dropped. */
const acceptEvents = async (args: {
  kind: string;
  named: ChannelRow | null;
  events: readonly WebhookEvent[];
  undelivered: readonly UndeliveredPost[];
}): Promise<void> => {
  const { kind, named } = args;
  const channelOf = (routingKey: string) => {
    return db.Channel.findOne({
      where: {
        kind,
        routingKey,
        active: true,
        ...(named && { id: named.id as number }),
      },
    });
  };
  for (const { routingKey, ...event } of args.events) {
    const channel = await channelOf(routingKey);
    if (channel) await acceptInbound({ channel, event });
    else log('acceptEvents: dropped one of no active %s channel', kind);
  }
  for (const { messageId, routingKey, said } of args.undelivered) {
    const channel = await channelOf(routingKey);
    if (channel) await reportUndelivered({ channel, messageId, said });
  }
};

/**
 * Answers a provider's request on the URL of its app (`channelId` null) or of
 * one channel. Events are answered `200` once every one is stored.
 */
export const receiveWebhook = async (args: {
  kind: string;
  channelId: string | null;
  request: WebhookRequest;
}): Promise<{ status: number; body: string; contentType?: string }> => {
  const { channelId, kind, request } = args;
  const webhook = webhookOf({ kind, url: channelId ? 'channel' : 'app' });
  if (!webhook) throw notFound({ noun: 'Channel', id: channelId ?? kind });
  const named = await channelOfUrl({ kind, channelId });
  const outcome = webhook.receive({
    request,
    channel: named && connectedChannel(named),
  });
  if (outcome.type === 'reply') {
    const { body, contentType, status } = outcome;
    return { status, body, contentType };
  }
  if (outcome.type === 'rejected') {
    log('receiveWebhook: rejected kind=%s status=%d', kind, outcome.status);
    return { status: outcome.status, body: '' };
  }
  const { events, undelivered } = outcome;
  await acceptEvents({ kind, named, events, undelivered });
  return { status: 200, body: '' };
};

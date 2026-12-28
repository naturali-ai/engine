import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import { postToDeliveryUrl } from './actorSignInCodeDelivery';
import { readActorSignInCodeDelivery } from './actorSignInCodeSettings';
import { provedEmailOf } from './channelLinkAccount';
import { linkNoticeText } from './channelLinkNoticeText';
import { linkNoticeQueue } from './channelQueueNames';
import type { Routing } from './channelRoutingSteps';
import type { Transaction } from './dbTransaction';
import { enqueue, kickQueue, type QueueItem } from './queue';

/**
 * Tells an account's owner that a chat was linked to it, at the address the
 * account proved, through the URL sign-in codes are delivered to. The item
 * commits with the link, and holds no address of the owner's.
 */

const log = createDebug('naturali-engine:channel-links');

const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

type LinkNoticePayload = {
  actor_id: number;
  /** The kind and its title. */
  channel: string;
  channel_title: string;
  /** The contact, masked. */
  contact: string;
  language: string | null;
  linked_at: string;
};

/** Queues the notice in the transaction that links. */
export const queueLinkNotice = async (
  args: Pick<Routing, 'definition' | 'message'> & {
    actorDbId: number;
    language: string | null;
    transaction: Transaction;
  }
): Promise<void> => {
  const { definition, message, transaction } = args;
  const payload: LinkNoticePayload = {
    actor_id: args.actorDbId,
    channel: definition.kind,
    channel_title: definition.title,
    contact: definition.maskContact(message.place),
    language: args.language,
    linked_at: new Date().toISOString(),
  };
  await enqueue({ queue: linkNoticeQueue, payload, transaction });
  transaction.afterCommit(() => {
    kickQueue({ queue: linkNoticeQueue });
  });
};

const payloadOf = ({ payload }: QueueItem): LinkNoticePayload => {
  const { language } = payload;
  return {
    actor_id: Number(payload.actor_id),
    channel: String(payload.channel),
    channel_title: String(payload.channel_title),
    contact: String(payload.contact),
    language: typeof language === 'string' ? language : null,
    linked_at: String(payload.linked_at),
  };
};

/** Sends one notice; none for an account that is gone or proved no address. */
export const handleLinkNotice = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const { channel, contact, language, ...notice } = payloadOf(args.item);
  const delivery = readActorSignInCodeDelivery();
  const actor = await findActor({
    where: { id: notice.actor_id },
    attributes: ['id'],
    include: [
      { model: db.Project, as: 'project', attributes: ['publicId', 'name'] },
    ],
  });
  const email =
    actor && (await provedEmailOf({ actorDbId: actor.id as number }));
  if (!delivery || !actor || !email) {
    log(
      'handleLinkNotice: item=%s not sent url=%s actor=%s email=%s',
      args.item.publicId,
      delivery !== null,
      actor !== null,
      email !== null
    );
    return;
  }
  const { project } = actor;
  const detail = await postToDeliveryUrl({
    delivery,
    body: {
      email,
      purpose: 'channel_linked',
      project_id: project.publicId,
      language,
      ...linkNoticeText({
        channel: notice.channel_title,
        contact,
        project: project.name,
        linkedAt: new Date(notice.linked_at),
        language,
      }),
      channel,
      contact,
      linked_at: notice.linked_at,
    },
  });
  if (detail === null) return;
  throw new DomainError(
    'ACTOR_SIGN_IN_CODE_DELIVERY_FAILED',
    `The notice of a linked chat could not be handed to the delivery URL: ${detail}`
  );
};

/** Doubles from two seconds to an hour: three hours over every attempt. */
export const linkNoticeRetryDelayMs = (args: { failures: number }): number => {
  return Math.min(1000 * 2 ** args.failures, MAX_RETRY_DELAY_MS);
};

/** The item stays, with why: the link stands without its notice. */
export const handleLinkNoticeFailed = async (args: {
  item: QueueItem;
}): Promise<void> => {
  log('handleLinkNoticeFailed: item=%s', args.item.publicId);
};

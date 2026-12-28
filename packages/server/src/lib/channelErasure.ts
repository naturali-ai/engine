import createDebug from 'debug';

import { db } from '../db';
import { erasureQueue } from './channelQueueNames';
import type { Transaction } from './dbTransaction';
import { enqueue, kickQueue } from './queue';
import { containment } from './structuredFilter';
import { engineSystemTags } from './systemTags';
import type { SystemTags } from './tags';

/**
 * Takes a person's dialogue from a channel or an address. Its rows go in the
 * caller's transaction, so no later message continues it, and an item of
 * `channel_erasures` that commits with them deletes the sessions, the minted
 * actors and the files (`channelEraser.ts`).
 */

const log = createDebug('naturali-engine:channelErasure');

/** What an item still has to delete, each by its public id. */
export type ErasurePayload = {
  project_id: number;
  sessions: string[];
  /** The conversations of `sessions`, for the documents filed under each. */
  conversations: string[];
  /** Minted for what is erased, each kept while an address speaks as it. */
  actors: string[];
  /** The deleted channel whose files go. */
  channel: string | null;
};

type AddressRow = InstanceType<(typeof db)['Address']>;
type ChannelRow = InstanceType<(typeof db)['Channel']>;

const enqueueErasure = async (args: {
  payload: ErasurePayload;
  transaction: Transaction;
}): Promise<void> => {
  const { payload, transaction } = args;
  const { actors, channel, sessions } = payload;
  if (sessions.length + actors.length === 0 && channel === null) return;
  await enqueue({ queue: erasureQueue, payload, transaction });
  transaction.afterCommit(() => {
    kickQueue({ queue: erasureQueue });
  });
};

/** The actors the conversations minted, once nothing else can add to them. */
const takeConversations = async (args: {
  where: { channelId: number } | { addressId: number };
  transaction: Transaction;
}): Promise<{ count: number; actorDbIds: number[] }> => {
  const { transaction, where } = args;
  const rows = await db.ChannelConversation.findAll({
    where,
    attributes: ['id', 'actorId'],
    transaction,
    lock: true,
  });
  await db.ChannelConversation.destroy({ where, transaction });
  return {
    count: rows.length,
    actorDbIds: rows.flatMap(({ actorId }) => {
      return actorId === null ? [] : [actorId];
    }),
  };
};

const detachWhere = async (args: {
  projectId: number;
  where: { channelId: number } | { addressId: number };
  tag: SystemTags;
  /** Locks the channel or the address, so none of its dialogues begins. */
  lockOwner: () => Promise<unknown>;
  mintedActorDbId: number | null;
  /** The actor whose sessions the caller erases, and which it settles. */
  deletingActorDbId: number | null;
  channel: string | null;
  transaction: Transaction;
}): Promise<number> => {
  const { deletingActorDbId, projectId, transaction, where } = args;
  // The events first: a turn being settled holds its own while it waits for
  // the owner's row, so the other order would deadlock.
  await db.ChannelInbound.destroy({ where, transaction });
  await args.lockOwner();
  await db.ChannelDelivery.destroy({ where, transaction });
  const { actorDbIds, count } = await takeConversations({ where, transaction });
  // Read last: a session commits with its conversation's link to it.
  const sessions = await db.Session.findAll({
    where: {
      projectId,
      ...containment({ attribute: 'systemTags', bag: args.tag }),
    },
    attributes: ['publicId', 'actorId'],
    include: [
      { model: db.Conversation, as: 'conversation', attributes: ['publicId'] },
    ],
    transaction,
  });
  const erased = sessions.filter(({ actorId }) => {
    return deletingActorDbId === null || actorId !== deletingActorDbId;
  });
  const minted = new Set([...actorDbIds, args.mintedActorDbId]);
  const actors = await db.Actor.findAll({
    where: {
      id: [...minted].filter((id) => {
        return id !== null && id !== deletingActorDbId;
      }),
    },
    attributes: ['publicId'],
    transaction,
  });
  await enqueueErasure({
    payload: {
      project_id: projectId,
      sessions: erased.map(({ publicId }) => {
        return publicId;
      }),
      conversations: erased.map(({ conversation }) => {
        return conversation.publicId;
      }),
      actors: actors.map(({ publicId }) => {
        return publicId;
      }),
      channel: args.channel,
    },
    transaction,
  });
  log('detachWhere: tag=%o conversations=%d', args.tag, count);
  return count;
};

/**
 * Takes what an address said as its current actor, on every channel, and the
 * actor if it was minted for it. In the transaction that gives the address
 * another actor or deletes it. Answers how many conversations it had.
 */
export const detachAddress = async (args: {
  /** As the transaction reads it, before it changes. */
  address: AddressRow;
  /** Set by what erases the address's actor's sessions itself. */
  deletingActorDbId?: number;
  transaction: Transaction;
}): Promise<number> => {
  const { address, transaction } = args;
  const id = address.id as number;
  return detachWhere({
    projectId: address.projectId,
    where: { addressId: id },
    tag: engineSystemTags({ address: address.publicId }),
    lockOwner: () => {
      return db.Address.findByPk(id, { transaction, lock: true });
    },
    mintedActorDbId: address.actorBound ? null : address.actorId,
    deletingActorDbId: args.deletingActorDbId ?? null,
    channel: null,
    transaction,
  });
};

/** Takes every dialogue of a channel, in the transaction that deletes it. */
export const detachChannel = async (args: {
  channel: ChannelRow;
  transaction: Transaction;
}): Promise<void> => {
  const { channel, transaction } = args;
  const id = channel.id as number;
  await detachWhere({
    projectId: channel.projectId,
    where: { channelId: id },
    tag: engineSystemTags({ channel: channel.publicId }),
    lockOwner: () => {
      return db.Channel.findByPk(id, { transaction, lock: true });
    },
    mintedActorDbId: null,
    deletingActorDbId: null,
    channel: channel.publicId,
    transaction,
  });
};

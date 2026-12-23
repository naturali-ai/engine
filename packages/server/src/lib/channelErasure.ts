import createDebug from 'debug';

import { db } from '../db';
import { removeSession } from './sessions';
import { containment } from './structuredFilter';
import { SYSTEM_FILE_RELEASES } from './systemFileRelease';
import type { SystemTags } from './tags';

/**
 * Erasing what a channel or an address holds of a person: their conversations,
 * the sessions they opened, the stored provider events and the actors minted
 * for them.
 */

const log = createDebug('naturali-engine:channelErasure');

export type ErasedConversations = {
  conversations: number;
  /** Public ids of the actors these conversations minted, left for the caller to delete. */
  mintedActors: string[];
};

const removeTaggedSessions = async (args: {
  projectId: number;
  tag: SystemTags;
}): Promise<void> => {
  const sessions = await db.Session.findAll({
    where: {
      projectId: args.projectId,
      ...containment({ attribute: 'systemTags', bag: args.tag }),
    },
  });
  for (const session of sessions) await removeSession({ session });
};

const eraseWhere = async (args: {
  projectId: number;
  where: { channelId: number } | { addressId: number };
  tag: SystemTags;
}): Promise<ErasedConversations> => {
  const conversations = await db.ChannelConversation.findAll({
    where: args.where,
    include: [{ model: db.Actor, as: 'actor', attributes: ['publicId'] }],
  });
  // Inbound first: with no event left to handle, nothing opens a session
  // between the sweep and the delete.
  await db.ChannelInbound.destroy({ where: args.where });
  await db.ChannelDelivery.destroy({ where: args.where });
  await db.ChannelConversation.destroy({ where: args.where });
  await removeTaggedSessions(args);
  log('eraseWhere: tag=%o conversations=%d', args.tag, conversations.length);
  return {
    conversations: conversations.length,
    mintedActors: conversations.flatMap(({ actor }) => {
      return actor ? [actor.publicId] : [];
    }),
  };
};

export const eraseChannelConversations = async (channel: {
  id?: number;
  publicId: string;
  projectId: number;
}): Promise<ErasedConversations> => {
  const { projectId, publicId } = channel;
  const erased = await eraseWhere({
    projectId,
    where: { channelId: channel.id as number },
    tag: { channel: publicId },
  });
  await SYSTEM_FILE_RELEASES.channels({ projectId, channelPublicId: publicId });
  return erased;
};

export const eraseAddressConversations = (address: {
  id?: number;
  publicId: string;
  projectId: number;
}): Promise<ErasedConversations> => {
  return eraseWhere({
    projectId: address.projectId,
    where: { addressId: address.id as number },
    tag: { address: address.publicId },
  });
};

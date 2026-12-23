/**
 * The order the memory rules keep: the facts of one owner's turns are compared
 * with one another, so they are read and written in the order the turns ended.
 */
import { db } from '../db';
import type { Transaction } from './dbTransaction';

type ConversationRow = InstanceType<(typeof db)['Conversation']>;

/** The conversation's owner, or the conversation itself when it has none. */
export const conversationThread = (conversation: ConversationRow): string => {
  return conversation.actorId === null
    ? `conversation:${conversation.id}`
    : `actor:${conversation.actorId}`;
};

/** The thread of the conversation an event names; null for a bare turn. */
export const turnOwnerOf = async (args: {
  conversationPublicId: unknown;
  transaction: Transaction;
}): Promise<string | null> => {
  const { conversationPublicId, transaction } = args;
  if (typeof conversationPublicId !== 'string') return null;
  const conversation = await db.Conversation.findOne({
    where: { publicId: conversationPublicId },
    attributes: ['id', 'actorId'],
    transaction,
  });
  return conversation && conversationThread(conversation);
};

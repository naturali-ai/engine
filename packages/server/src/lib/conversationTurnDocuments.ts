import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { SYSTEM_FILE_RELEASES } from './systemFileRelease';

/**
 * The one way a conversation or a message leaves the database, so every turn
 * document goes with the last message that references it.
 */

const log = createDebug('naturali-engine:conversationTurnDocuments');

/** Deletes a conversation; its messages and its session cascade with it. */
export const destroyConversation = async (args: {
  conversationId: number;
  /** Stores the deletion's event, in its transaction. */
  announce: (transaction: Transaction) => Promise<void>;
}): Promise<void> => {
  log('destroyConversation: conversationId=%d', args.conversationId);
  const messages = await db.ConversationMessage.findAll({
    where: { conversationId: args.conversationId },
    attributes: ['documentId'],
  });
  await db.sequelize.transaction(async (transaction) => {
    await db.Conversation.destroy({
      where: { id: args.conversationId },
      transaction,
    });
    await args.announce(transaction);
  });
  await SYSTEM_FILE_RELEASES.conversations({
    documentIds: messages.map((message) => {
      return message.documentId;
    }),
  });
};

export const destroyConversationMessage = async (args: {
  message: InstanceType<(typeof db)['ConversationMessage']>;
  /** Stores the deletion's event, in its transaction; null announces none. */
  announce: ((transaction: Transaction) => Promise<void>) | null;
}): Promise<void> => {
  log('destroyConversationMessage: documentId=%d', args.message.documentId);
  await db.sequelize.transaction(async (transaction) => {
    await args.message.destroy({ transaction });
    await args.announce?.(transaction);
  });
  await SYSTEM_FILE_RELEASES.conversations({
    documentIds: [args.message.documentId],
  });
};

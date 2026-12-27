import { findMessageRow, mapMessage } from './conversationMessages';
import {
  announceMessageDeleted,
  destroyConversationMessage,
} from './conversationTurnDocuments';

export const removeConversationMessage = async (args: {
  conversationId: string;
  documentId: string;
}) => {
  const message = await findMessageRow({
    conversationPublicId: args.conversationId,
    documentPublicId: args.documentId,
  });

  if (!message) {
    return null;
  }

  // Mapped before the delete: the event carries the message as it stood.
  const mapped = await mapMessage(message);

  await destroyConversationMessage({
    message,
    announce: (transaction) => {
      return announceMessageDeleted({
        message,
        conversationPublicId: args.conversationId,
        mapped,
        transaction,
      });
    },
  });

  return { conversationId: args.conversationId, documentId: args.documentId };
};

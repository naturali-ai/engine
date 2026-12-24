import { db } from '../db';
import { findMessageRow, mapMessage } from './conversationMessages';
import { destroyConversationMessage } from './conversationTurnDocuments';
import { emitResourceEvent } from './eventBus';

export const removeConversationMessage = async (args: {
  conversationId: string;
  documentId: string;
}) => {
  const conversation = await db.Conversation.findOne({
    where: { publicId: args.conversationId },
  });

  if (!conversation) {
    return null;
  }

  const document = await db.Document.findOne({
    where: { publicId: args.documentId },
  });

  if (!document) {
    return null;
  }

  const message = await findMessageRow({
    conversationId: conversation.id,
    documentId: document.id,
  });

  if (!message) {
    return null;
  }

  // Mapped before the delete: the event carries the message as it stood.
  const mapped = await mapMessage(message);

  await destroyConversationMessage({
    message,
    announce: (transaction) => {
      return emitResourceEvent({
        transaction,
        type: 'conversation_messages.deleted',
        projectId: conversation.projectId,
        resourceType: 'conversation_message',
        resourceId: args.documentId,
        path: message.document?.file?.path,
        data: { ...mapped, conversation_id: args.conversationId },
      });
    },
  });

  return { conversationId: args.conversationId, documentId: args.documentId };
};

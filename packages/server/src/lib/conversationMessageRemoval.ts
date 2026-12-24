import { findMessageRow, mapMessage } from './conversationMessages';
import { destroyConversationMessage } from './conversationTurnDocuments';
import { emitResourceEvent } from './eventBus';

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
      return emitResourceEvent({
        transaction,
        type: 'conversation_messages.deleted',
        projectId: message.conversation.projectId,
        resourceType: 'conversation_message',
        resourceId: args.documentId,
        path: message.document?.file?.path,
        data: { ...mapped, conversation_id: args.conversationId },
      });
    },
  });

  return { conversationId: args.conversationId, documentId: args.documentId };
};

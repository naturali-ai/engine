import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  conversationMessageIncludes,
  type ConversationMessageRow,
  mapMessage,
} from './conversationMessages';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { turnDocumentOwner } from './filePaths';
import { releaseSystemFiles } from './systemFileRelease';

/**
 * The one way a conversation or a message leaves the database. A turn document
 * belongs to the conversation it is filed under; any other conversation's
 * message naming it is a reference that goes with it.
 */

const log = createDebug('naturali-engine:conversationTurnDocuments');

const REFUSAL_SAMPLE = 20;

type MessageRow = ConversationMessageRow & {
  conversation: InstanceType<(typeof db)['Conversation']>;
};

const findMessagesNamingDocument = async (args: {
  documentId: number;
  transaction: Transaction;
}): Promise<MessageRow[]> => {
  return db.ConversationMessage.findAll({
    where: { documentId: args.documentId },
    include: [
      { model: db.Conversation, as: 'conversation', required: true },
      ...conversationMessageIncludes(),
    ],
    order: [['id', 'ASC']],
    transaction: args.transaction,
  });
};

/** Stores `conversation_messages.deleted`, carrying the message as it stood. */
export const announceMessageDeleted = (args: {
  message: MessageRow;
  conversationPublicId: string;
  mapped: Awaited<ReturnType<typeof mapMessage>>;
  transaction: Transaction;
}): Promise<void> => {
  return emitResourceEvent({
    transaction: args.transaction,
    type: 'conversation_messages.deleted',
    projectId: args.message.conversation.projectId,
    resourceType: 'conversation_message',
    resourceId: args.mapped.document_id,
    path: args.message.document?.file?.path,
    data: { ...args.mapped, conversation_id: args.conversationPublicId },
  });
};

const destroyMessages = async (args: {
  documentId: number;
  messages: MessageRow[];
  transaction: Transaction;
}): Promise<void> => {
  for (const message of args.messages) {
    await announceMessageDeleted({
      message,
      conversationPublicId: message.conversation.publicId,
      mapped: await mapMessage(message),
      transaction: args.transaction,
    });
  }
  await db.ConversationMessage.destroy({
    where: { documentId: args.documentId },
    transaction: args.transaction,
  });
};

/** Runs in a turn document's delete: every message naming it goes too. */
export const destroyMessagesNamingTurn = async (args: {
  documentId: number;
  transaction: Transaction;
}): Promise<void> => {
  const messages = await findMessagesNamingDocument(args);
  log(
    'destroyMessagesNamingTurn: documentId=%d messages=%d',
    args.documentId,
    messages.length
  );
  await destroyMessages({ ...args, messages });
};

/**
 * Runs in a caller's document delete, before its row goes: a turn document
 * takes every message naming it; any other document a message names is refused.
 */
export const releaseMessagesNamingDocument = async (args: {
  documentId: number;
  documentPublicId: string;
  path: string | null | undefined;
  transaction: Transaction;
}): Promise<void> => {
  const messages = await findMessagesNamingDocument(args);
  if (messages.length === 0) return;
  const conversationIds = messages.map((message) => {
    return message.conversation.publicId;
  });
  log(
    'releaseMessagesNamingDocument: documentId=%d conversations=%d',
    args.documentId,
    conversationIds.length
  );
  if (!turnDocumentOwner({ path: args.path })) {
    throw new DomainError(
      'DOCUMENT_HAS_MESSAGES',
      `Document '${args.documentPublicId}' is named by a message in ${conversationIds.length} conversation(s).`,
      {
        conversation_ids: conversationIds.slice(0, REFUSAL_SAMPLE),
        conversation_count: conversationIds.length,
      }
    );
  }
  await destroyMessages({ ...args, messages });
};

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
  const release = await db.sequelize.transaction(async (transaction) => {
    await db.Conversation.destroy({
      where: { id: args.conversationId },
      transaction,
    });
    await args.announce(transaction);
    return releaseSystemFiles({
      module: 'conversations',
      args: {
        documentIds: messages.map((message) => {
          return message.documentId;
        }),
      },
      transaction,
    });
  });
  await release();
};

export const destroyConversationMessage = async (args: {
  message: InstanceType<(typeof db)['ConversationMessage']>;
  /** Stores the deletion's event, in its transaction; null announces none. */
  announce: ((transaction: Transaction) => Promise<void>) | null;
}): Promise<void> => {
  log('destroyConversationMessage: documentId=%d', args.message.documentId);
  const release = await db.sequelize.transaction(async (transaction) => {
    await args.message.destroy({ transaction });
    await args.announce?.(transaction);
    return releaseSystemFiles({
      module: 'conversations',
      args: { documentIds: [args.message.documentId] },
      transaction,
    });
  });
  await release();
};

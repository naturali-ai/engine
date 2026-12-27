import createDebug from 'debug';

import { db } from '../db';
import {
  destroyMessagesNamingTurn,
  releaseMessagesNamingDocument,
} from './conversationTurnDocuments';
import type { Transaction } from './dbTransaction';
import {
  emitDocumentLifecycleEvent,
  fetchDocumentWithContext,
} from './documentLoaders';
import { mapDocument } from './documentMapper';
import { documentVersionStore } from './documentVersionSnapshot';
import { turnDocumentOwner } from './filePaths';
import { getStorageProvider } from './fileStorage';

/**
 * The one way a document row leaves the database, short of its project's
 * delete; `tests/harness/documentReferences.test.mjs` holds what happens to each
 * row naming it.
 */

const log = createDebug('naturali-engine:documentDeletion');

type DocumentWithContext = NonNullable<
  Awaited<ReturnType<typeof fetchDocumentWithContext>>
>;

const removeDocument = async (args: {
  doc: DocumentWithContext;
  /** Clears the conversation messages naming it, in its transaction. */
  releaseMessages: (transaction: Transaction) => Promise<void>;
}): Promise<void> => {
  const { doc } = args;
  const file = doc.file;
  // Mapped before the delete: the event carries the document as it stood.
  const record = mapDocument(doc);
  // Archives are owned by their document, so they go first and no orphan row
  // is left behind. `DELETE` is the permanent act; withdrawal is the one that
  // keeps the history.
  await db.sequelize.transaction(async (transaction) => {
    await args.releaseMessages(transaction);
    await documentVersionStore.deleteVersions({
      resourceDbId: doc.id as number,
      transaction,
    });
    await doc.destroy({ transaction });
    if (file) {
      await file.destroy({ transaction });
    }
    await emitDocumentLifecycleEvent({
      type: 'documents.deleted',
      doc,
      data: record,
      transaction,
    });
  });

  // The bytes go once no row references them, so a refused delete keeps them.
  if (file?.storagePath) {
    const provider = getStorageProvider({ storageType: file.storageType });
    await provider.delete({ storagePath: file.storagePath });
  }
};

export const deleteDocument = async (args: { id: string }) => {
  log('deleteDocument: id=%s', args.id);
  const doc = await fetchDocumentWithContext(args.id);

  if (!doc) return null;

  await removeDocument({
    doc,
    releaseMessages: (transaction) => {
      return releaseMessagesNamingDocument({
        documentId: doc.id as number,
        documentPublicId: doc.publicId,
        path: doc.file?.path,
        transaction,
      });
    },
  });

  return true;
};

/**
 * Deletes a turn document once its own conversation holds no message naming
 * it, with every message of another conversation naming it. Any other
 * document stays: a message only references it.
 */
export const releaseTurnDocument = async (args: { id: string }) => {
  const doc = await fetchDocumentWithContext(args.id);
  const owner = turnDocumentOwner({ path: doc?.file?.path });
  if (!doc || !owner) return false;

  const held = await db.ConversationMessage.count({
    where: { documentId: doc.id as number },
    include: [
      {
        model: db.Conversation,
        as: 'conversation',
        where: { publicId: owner },
        required: true,
      },
    ],
  });
  log('releaseTurnDocument: id=%s held=%d', args.id, held);
  if (held > 0) return false;

  await removeDocument({
    doc,
    releaseMessages: (transaction) => {
      return destroyMessagesNamingTurn({
        documentId: doc.id as number,
        transaction,
      });
    },
  });
  return true;
};

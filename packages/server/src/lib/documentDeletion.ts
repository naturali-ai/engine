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
import { releaseStorageObjects } from './storageRelease';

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
  /**
   * Clears the conversation messages naming it, in its transaction, with the
   * document row locked; false keeps the document.
   */
  releaseMessages: (transaction: Transaction) => Promise<boolean>;
}): Promise<boolean> => {
  const { doc } = args;
  const file = doc.file;
  // Mapped before the delete: the event carries the document as it stood.
  const record = mapDocument(doc);
  // Archives are owned by their document, so they go first and no orphan row
  // is left behind. `DELETE` is the permanent act; withdrawal is the one that
  // keeps the history.
  const release = await db.sequelize.transaction(async (transaction) => {
    // A message insert holds a key-share lock on the row it names: the lock
    // waits for one in flight, and the messages read after it see it.
    const locked = await db.Document.findByPk(doc.id as number, {
      attributes: ['id'],
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!locked) return null;
    if (!(await args.releaseMessages(transaction))) return null;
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
    // The bytes go once no row references them, so a refused delete keeps them.
    return releaseStorageObjects({ objects: file ? [file] : [], transaction });
  });
  if (!release) return false;
  await release();
  return true;
};

export const deleteDocument = async (args: { id: string }) => {
  log('deleteDocument: id=%s', args.id);
  const doc = await fetchDocumentWithContext(args.id);

  if (!doc) return null;

  const removed = await removeDocument({
    doc,
    releaseMessages: async (transaction) => {
      await releaseMessagesNamingDocument({
        documentId: doc.id as number,
        documentPublicId: doc.publicId,
        path: doc.file?.path,
        transaction,
      });
      return true;
    },
  });

  return removed || null;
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

  return removeDocument({
    doc,
    releaseMessages: async (transaction) => {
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
        transaction,
      });
      log('releaseTurnDocument: id=%s held=%d', args.id, held);
      if (held > 0) return false;
      await destroyMessagesNamingTurn({
        documentId: doc.id as number,
        transaction,
      });
      return true;
    },
  });
};

/**
 * Runs `write`, which stores a message naming the turn document `id`; a write
 * that stores none, such as the loser of a turn's reply, releases it.
 */
export const storeNamingTurnDocument = async <Written>(args: {
  id: string;
  write: () => Promise<Written>;
}): Promise<Written> => {
  try {
    return await args.write();
  } catch (error) {
    await releaseTurnDocument({ id: args.id });
    throw error;
  }
};

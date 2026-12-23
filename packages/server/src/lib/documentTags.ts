import { db } from '../db';
import {
  emitDocumentLifecycleEvent,
  fetchDocumentByIdWithContext,
  fetchDocumentWithContext,
} from './documentLoaders';
import { mapDocument } from './documentMapper';
import { assertCallerPath } from './filePaths';
import { mergeTags } from './tags';

export const getDocumentTags = async (args: { id: string }) => {
  const doc = await db.Document.findOne({ where: { publicId: args.id } });
  /* istanbul ignore next -- the route resolved it: only a delete in between. */
  if (!doc) return null;
  return doc.tags ?? {};
};

export const updateDocumentTags = async (args: {
  id: string;
  tags: Record<string, string>;
  merge?: boolean;
}) => {
  const doc = await fetchDocumentWithContext(args.id);

  /* istanbul ignore next -- the route resolved it: only a delete in between. */
  if (!doc) return null;

  // A document the runtime filed is its record of a turn, not a caller's bag
  // to relabel — and a replaceable tag would not be a marker at all.
  assertCallerPath(doc.file?.path);

  const newTags = mergeTags({
    current: doc.tags,
    incoming: args.tags,
    merge: args.merge,
  });

  await db.sequelize.transaction(async (transaction) => {
    await doc.update({ tags: newTags }, { transaction });
    const refreshed = await fetchDocumentByIdWithContext(
      doc.id as number,
      transaction
    );
    await emitDocumentLifecycleEvent({
      type: 'documents.updated',
      doc: refreshed!,
      data: mapDocument(refreshed!),
      transaction,
    });
  });

  // The tag routes' contract is the tag map itself, not the document.
  return newTags;
};

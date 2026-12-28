import { db } from '../db';
import { notFound } from '../errors';
import { readFileBuffer } from './fileStorage';

export const readStoredFileContent = async (
  file?: InstanceType<(typeof db)['File']>
): Promise<string | null> => {
  if (!file?.storagePath) return null;
  const buffer = await readFileBuffer({
    storageType: file.storageType,
    storagePath: file.storagePath,
  });
  return buffer ? buffer.toString('utf-8') : null;
};

/**
 * The document a message names, in the conversation's project, with the text
 * read before `insertMessage` takes the conversation's lock.
 */
export const readMessageDocument = async (args: {
  documentId: string;
  projectId: number;
}) => {
  const document = await db.Document.findOne({
    where: { publicId: args.documentId },
    include: [{ model: db.File, as: 'file' }],
  });
  if (!document || document.file?.projectId !== args.projectId) {
    throw notFound({ noun: 'Document', id: args.documentId });
  }
  return {
    document: { id: document.id as number, publicId: document.publicId },
    content: await readStoredFileContent(document.file),
  };
};

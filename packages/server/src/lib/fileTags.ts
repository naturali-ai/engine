import { db } from '../db';
import { emitFileEvent } from './fileEvents';
import { assertCallerPath } from './filePaths';
import { mergeTags } from './tags';

export const getFileTags = async (args: { id: string }) => {
  const file = await db.File.findOne({ where: { publicId: args.id } });

  /* istanbul ignore next -- the route resolved it: only a delete in between. */
  if (!file) return null;

  return { ...file.tags };
};

export const updateFileTags = async (args: {
  id: string;
  tags: Record<string, string>;
  merge?: boolean;
}) => {
  const file = await db.File.findOne({ where: { publicId: args.id } });

  /* istanbul ignore next -- the route resolved it: only a delete in between. */
  if (!file) return null;

  assertCallerPath(file.path);

  const newTags = mergeTags({
    current: file.tags,
    incoming: args.tags,
    merge: args.merge,
  });
  await db.sequelize.transaction(async (transaction) => {
    await file.update({ tags: newTags }, { transaction });
    await emitFileEvent({ type: 'files.updated', file, transaction });
  });

  // The tag routes' contract is the tag map itself, not the file resource.
  return newTags;
};

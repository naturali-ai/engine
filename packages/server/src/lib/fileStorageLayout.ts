import path from 'node:path';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import type { FileStorageProvider } from './fileStorage';
import type { StorageBody } from './storageBody';

declare const storageObjectPathBrand: unique symbol;

/**
 * A logical object location that has been through `buildObjectPath`.
 *
 * `FileStorageProvider.write` accepts nothing else, so the layout below is the
 * only shape any backend can ever be handed — a new provider (GCS, Azure) and a
 * new module inherit it without opting in. A hand-rolled key is a compile
 * error, so no writer can start a second convention.
 */
export type StorageObjectPath = string & {
  readonly [storageObjectPathBrand]: true;
};

/**
 * The category segment for a file at `normalizedPath`: its leading directory,
 * or `files` for a root-level file. Shared with the layout so a caller cannot
 * bucket its objects differently from the path it recorded on the row.
 */
export const categoryFromPath = (normalizedPath: string | null): string => {
  if (!normalizedPath) return 'files';
  const segments = normalizedPath.split('/').filter(Boolean);
  return segments.length > 1 ? segments[0] : 'files';
};

/**
 * Backend-agnostic logical location for a file's bytes:
 * `{projectPublicId}/{category}/{fileId}{ext}`. The storage provider turns this
 * into a concrete `storagePath` (an on-disk path for local, an object key for
 * s3).
 *
 * `extension` overrides the one derived from `filename` for a writer whose
 * bytes are not the file's download name — a document's stored object is always
 * UTF-8 text, even when the document is named after the binary it came from.
 */
export const buildObjectPath = (args: {
  projectPublicId: string;
  category: string;
  fileId: string;
  filename?: string | null;
  extension?: string;
}): StorageObjectPath => {
  const ext =
    args.extension ?? (args.filename ? path.extname(args.filename) : '');
  const objectPath = `${args.projectPublicId}/${args.category}/${args.fileId}${ext}`;
  return objectPath as StorageObjectPath;
};

/**
 * Writes a file record's bytes through `provider` and records the resulting
 * `storagePath` and `size` back onto the row. Every writer goes through here so
 * the row never disagrees with where the bytes actually landed.
 *
 * `row: 'new'` is a row created for these bytes: a failed write removes it, so
 * no row points at bytes that never landed. `'existing'` keeps the row, whose
 * previous object the provider leaves in place.
 */
export const persistFileBytes = async (args: {
  provider: FileStorageProvider;
  file: InstanceType<(typeof db)['File']>;
  row: 'new' | 'existing';
  projectPublicId: string;
  category: string;
  body: StorageBody;
  contentType?: string;
  extension?: string;
  transaction?: Transaction;
  /** Stores the file's event with the write that gives it its bytes. */
  announce?: (transaction: Transaction) => Promise<void>;
}) => {
  let storagePath: string;
  try {
    ({ storagePath } = await args.provider.write({
      objectPath: buildObjectPath({
        projectPublicId: args.projectPublicId,
        category: args.category,
        fileId: args.file.publicId,
        filename: args.file.filename,
        extension: args.extension,
      }),
      body: args.body,
      contentType: args.contentType,
    }));
  } catch (error) {
    if (args.row === 'new') {
      await args.file.destroy({ transaction: args.transaction });
    }
    throw error;
  }
  const columns = {
    storagePath,
    size: args.body.size,
    ...(args.contentType !== undefined
      ? { contentType: args.contentType }
      : {}),
  };
  const { announce } = args;
  if (!announce) {
    await args.file.update(columns, { transaction: args.transaction });
    return;
  }
  await db.sequelize.transaction(
    { transaction: args.transaction },
    async (transaction) => {
      await args.file.update(columns, { transaction });
      await announce(transaction);
    }
  );
};

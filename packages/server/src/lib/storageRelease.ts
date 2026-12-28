import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { declareRelease, fieldsOf, listOf, queueRelease } from './fileRelease';
import { getStorageProvider } from './fileStorage';

/**
 * The one way stored bytes are deleted: queued in the transaction that deletes
 * the rows naming them, so no read references an object mid-delete and a
 * crash after the commit strands none.
 */

const log = createDebug('naturali-engine:storageRelease');

/** A row's stored object; a row with no `storagePath` stores none. */
type StoredObjectOf = { storagePath: string | null; storageType: string };

const storageObjects = declareRelease({
  kind: 'storage_objects',
  // Every object is tried; any failure leaves the item to run again.
  run: async (args) => {
    const objects = listOf(args.objects).map(fieldsOf);
    log('storageObjects: %d objects', objects.length);
    const results = await Promise.allSettled(
      objects.map((object) => {
        return getStorageProvider({
          storageType: String(object.storageType),
        }).delete({ storagePath: String(object.storagePath) });
      })
    );
    const failed = results.find((result) => {
      return result.status === 'rejected';
    });
    if (failed) throw failed.reason;
  },
});

/** Deletes the objects once the transaction deleting their rows commits. */
export const releaseStorageObjects = async (args: {
  objects: StoredObjectOf[];
  transaction: Transaction;
}): Promise<() => Promise<void>> => {
  const objects = args.objects.flatMap(({ storagePath, storageType }) => {
    return storagePath ? [{ storagePath, storageType }] : [];
  });
  if (objects.length === 0) {
    return async () => {};
  }
  return queueRelease({
    release: storageObjects,
    args: { objects },
    transaction: args.transaction,
  });
};

/** Deletes the file rows, and their bytes once the rows are gone. */
export const destroyStoredFiles = async (
  files: Array<InstanceType<(typeof db)['File']>>
): Promise<void> => {
  log('destroyStoredFiles: %d files', files.length);
  if (files.length === 0) return;
  const release = await db.sequelize.transaction(async (transaction) => {
    await db.File.destroy({
      where: {
        id: files.map((file) => {
          return file.id as number;
        }),
      },
      transaction,
    });
    return releaseStorageObjects({ objects: files, transaction });
  });
  await release();
};

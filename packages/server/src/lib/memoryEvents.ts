import createDebug from 'debug';
import { db } from 'src/db';
import type { Transaction } from 'src/lib/dbTransaction';
import { emitResourceEvent } from 'src/lib/eventBus';
import { mapMemory, type MappedMemory, memories } from 'src/lib/memoryMapper';
import type { NaturaliEngineEventTypeFor } from 'src/lib/naturaliEngineEvents';

const log = createDebug('naturali-engine:memories');

/**
 * Announces a memory write in its transaction, and answers the memory. Every door that stores, changes or retracts a
 * memory emits through here, so a trigger sees a memory the same way whichever
 * door wrote it. The project is the memory store's: a memory has none of its
 * own.
 */
export const emitMemoryEvent = async (args: {
  type: NaturaliEngineEventTypeFor<'memory'>;
  memoryStoreId: number;
  /** Pass when already loaded, to skip the store lookup. */
  projectId?: number;
  /** The written row, read as its write left it. */
  row: { id?: unknown };
  transaction: Transaction;
}): Promise<MappedMemory> => {
  const { transaction } = args;
  const memory = mapMemory(await memories.reload(args.row, { transaction }));
  const projectId =
    args.projectId ??
    (
      await db.MemoryStore.findByPk(args.memoryStoreId, {
        attributes: ['projectId'],
        transaction,
      })
    )?.projectId;
  if (projectId == null) {
    log(
      'emitMemoryEvent: no store id=%d type=%s',
      args.memoryStoreId,
      args.type
    );
    return memory;
  }
  log('emitMemoryEvent: type=%s memoryId=%s', args.type, memory.id);
  await emitResourceEvent({
    transaction,
    type: args.type,
    projectId,
    resourceType: 'memory',
    resourceId: memory.id,
    parentId: memory.memory_store_id,
    data: memory,
  });
  return memory;
};

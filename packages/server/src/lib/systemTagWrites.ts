import createDebug from 'debug';

import { db } from '../db';
import { resolveOperatorSystemTags } from './systemTags';
import type { SystemTags } from './tags';

const log = createDebug('naturali-engine:system-tag-writes');

/** The record an operator system-tag write lands on, by its public id. */
export type SystemTagTarget =
  | {
      type:
        | 'actor'
        | 'conversation'
        | 'document'
        | 'file'
        | 'memory'
        | 'memory_store'
        | 'session';
      publicId: string;
    }
  | { type: 'collection_item'; collectionId: number; key: string };

type SystemTagRow = {
  systemTags: SystemTags;
  update: (values: { systemTags: SystemTags }) => Promise<unknown>;
};

// Read at call time: `db` is populated after module load.
const models = () => {
  return {
    actor: db.Actor,
    conversation: db.Conversation,
    document: db.Document,
    file: db.File,
    memory: db.Memory,
    memory_store: db.MemoryStore,
    session: db.Session,
  };
};

const findByPublicId = (args: {
  type: keyof ReturnType<typeof models>;
  publicId: string;
}): Promise<SystemTagRow | null> => {
  const model: {
    findOne: (options: {
      where: { publicId: string };
    }) => Promise<SystemTagRow | null>;
  } = models()[args.type];
  return model.findOne({ where: { publicId: args.publicId } });
};

/**
 * Writes the operator's keys into a record's `system_tags`
 * (`resolveOperatorSystemTags`) and returns the stored bag. A collection item
 * bumps its version, since its body changed.
 */
export const writeOperatorSystemTags = async (args: {
  target: SystemTagTarget;
  systemTags: SystemTags;
  merge: boolean;
}): Promise<SystemTags> => {
  log(
    'writeOperatorSystemTags: type=%s merge=%s',
    args.target.type,
    args.merge
  );
  if (args.target.type === 'collection_item') {
    const item = await db.CollectionItem.findOne({
      where: { collectionId: args.target.collectionId, key: args.target.key },
    });
    const next = resolveOperatorSystemTags({
      current: item!.systemTags,
      incoming: args.systemTags,
      merge: args.merge,
    });
    await item!.update({ systemTags: next, version: item!.version + 1 });
    return next;
  }
  const row = await findByPublicId({
    type: args.target.type,
    publicId: args.target.publicId,
  });
  const next = resolveOperatorSystemTags({
    current: row!.systemTags,
    incoming: args.systemTags,
    merge: args.merge,
  });
  await row!.update({ systemTags: next });
  return next;
};

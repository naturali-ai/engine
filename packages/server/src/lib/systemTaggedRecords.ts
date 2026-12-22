import { db } from '../db';
import type { SystemTags } from './tags';

export type SystemTaggedRow = {
  systemTags: SystemTags;
  update: (values: { systemTags: SystemTags }) => Promise<unknown>;
};

type SystemTaggedModel = {
  findOne: (options: {
    where: { publicId: string };
  }) => Promise<SystemTaggedRow | null>;
};

const SYSTEM_TAGGED_TYPES = [
  'actor',
  'ai_provider',
  'channel',
  'conversation',
  'document',
  'file',
  'formation',
  'ingestion_rule',
  'memory',
  'memory_store',
  'policy',
  'session',
  'task',
  'workflow',
] as const;

export type SystemTaggedType = (typeof SYSTEM_TAGGED_TYPES)[number];

/**
 * Every SRN type whose record carries `system_tags` and is named by its
 * public id, with its model. A collection item, named by its key under its
 * collection, is the one other (`systemTagWrites.ts`).
 * `tests/harness/systemTagChecks.test.mjs` fails when a model declaring
 * `systemTags` is in neither.
 */
// Read at call time: `db` is populated after module load.
const systemTaggedModels = (): Record<SystemTaggedType, SystemTaggedModel> => {
  return {
    actor: db.Actor,
    ai_provider: db.AiProvider,
    channel: db.Channel,
    conversation: db.Conversation,
    document: db.Document,
    file: db.File,
    formation: db.Formation,
    ingestion_rule: db.IngestionRule,
    memory: db.Memory,
    memory_store: db.MemoryStore,
    policy: db.Policy,
    session: db.Session,
    task: db.Task,
    workflow: db.Workflow,
  };
};

export const isSystemTaggedType = (type: string): type is SystemTaggedType => {
  return SYSTEM_TAGGED_TYPES.some((tagged) => {
    return tagged === type;
  });
};

/** The record of a system-tagged type by its public id, or null. */
export const findSystemTaggedRow = (args: {
  type: SystemTaggedType;
  publicId: string;
}): Promise<SystemTaggedRow | null> => {
  return systemTaggedModels()[args.type].findOne({
    where: { publicId: args.publicId },
  });
};

/**
 * The `systemTagBags` of a check on a name: one bag per step that names a
 * stored record of a system-tagged type, root first; a step naming no record
 * (a create, a collection) carries none.
 */
export const readSystemTagBags = async (args: {
  steps: readonly { type: string; id?: string }[];
}): Promise<SystemTags[]> => {
  const bags: SystemTags[] = [];
  for (const step of args.steps) {
    if (step.id === undefined || !isSystemTaggedType(step.type)) continue;
    const row = await findSystemTaggedRow({
      type: step.type,
      publicId: step.id,
    });
    bags.push(row?.systemTags ?? {});
  }
  return bags;
};

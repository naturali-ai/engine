import { db } from '../db';
import { findActor } from './actorResolution';
import { findSrnType } from './srnRegistry';
import type { SystemTags } from './tags';

export type SystemTaggedRow = {
  systemTags: SystemTags;
  /** Declared by the types `srnRegistry.ts` marks `tagged`. */
  tags?: Record<string, string> | null;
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
  const where = { publicId: args.publicId };
  // An actor's id may lead to another actor, whose bags then decide.
  if (args.type === 'actor') return findActor({ where });
  return systemTaggedModels()[args.type].findOne({ where });
};

/** A check's bags: one pair per tagged node, root first. */
export type StepTagBags = {
  tagBags: Record<string, string>[];
  systemTagBags: SystemTags[];
};

/** One tagged node's pair of bags: its `tags` only when its type is `tagged`. */
const readNodeBags = async (args: {
  type: SystemTaggedType;
  id: string;
}): Promise<{ tags: Record<string, string>; systemTags: SystemTags }> => {
  const row = await findSystemTaggedRow({
    type: args.type,
    publicId: args.id,
  });
  const tagged = findSrnType(args.type)?.tagged === true;
  return {
    tags: (tagged && row?.tags) || {},
    systemTags: row?.systemTags ?? {},
  };
};

/**
 * The bags of a check on a name: one pair per step that names a stored
 * record of a system-tagged type, root first; a step naming no record (a
 * create, a collection) carries none.
 */
export const readStepTagBags = async (args: {
  steps: readonly { type: string; id?: string }[];
}): Promise<StepTagBags> => {
  const bags: StepTagBags = { tagBags: [], systemTagBags: [] };
  for (const step of args.steps) {
    if (step.id === undefined || !isSystemTaggedType(step.type)) continue;
    const node = await readNodeBags({ type: step.type, id: step.id });
    bags.tagBags.push(node.tags);
    bags.systemTagBags.push(node.systemTags);
  }
  return bags;
};

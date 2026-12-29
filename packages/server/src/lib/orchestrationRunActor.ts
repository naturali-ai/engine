import { db } from '../db';
import { readWorkAuthority } from './actorAuthority';
import { findActor } from './actorResolution';
import type { WorkAuthority } from './workAuthority';

/**
 * Whether `actorId` (public id) is the end user an orchestration run serves,
 * the actor of its stored authority; a run serving nobody is no actor's.
 */
export const isActorsOrchestrationRun = async (args: {
  id: string;
  actorId: string;
}): Promise<boolean> => {
  const run = await db.OrchestrationRun.findOne({
    where: { publicId: args.id },
    attributes: ['authority'],
  });
  const authority = await readWorkAuthority(run?.authority);
  return authority?.actor === args.actorId;
};

/** The `actor_id` a run stores beside its sealed authority, naming its actor. */
export const runActorColumn = async (args: {
  authority: WorkAuthority | null;
  projectId: number;
}): Promise<number | null> => {
  const publicId = args.authority?.actor;
  if (!publicId) return null;
  const actor = await findActor({
    where: { publicId, projectId: args.projectId },
    attributes: ['id'],
  });
  return (actor?.id as number | undefined) ?? null;
};

/** The filter of a listing to one actor's runs: none when the actor is gone. */
export const actorRunsWhere = async (args: {
  actorId: string | undefined;
}): Promise<{ actorId?: number[] }> => {
  if (args.actorId === undefined) return {};
  const actor = await findActor({
    where: { publicId: args.actorId },
    attributes: ['id'],
  });
  return { actorId: actor ? [actor.id as number] : [] };
};

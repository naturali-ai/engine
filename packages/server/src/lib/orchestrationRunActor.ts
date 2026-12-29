import { db } from '../db';
import { readWorkAuthority } from './actorAuthority';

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

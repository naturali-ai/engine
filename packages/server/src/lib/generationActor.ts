import { db } from '../db';
import { findActor } from './actorResolution';

/**
 * Whether `actorId` (public id) is the end user a generation is attributed
 * to; one attributed to nobody is no actor's.
 */
export const isActorsGeneration = async (args: {
  id: string;
  actorId: string;
}): Promise<boolean> => {
  const actor = await findActor({
    where: { publicId: args.actorId },
    attributes: ['id'],
  });
  if (!actor) return false;
  const row = await db.Generation.findOne({
    where: { publicId: args.id, startedByActorId: actor.id },
    attributes: ['id'],
  });
  return row !== null;
};

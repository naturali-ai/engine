import type { Context } from 'src/Context';
import {
  type ActorDecisionsWhere,
  actorDecisionsWhere,
} from 'src/lib/decisionActors';

import { servedActor } from './servedActor';

/** The decisions a listing narrows to: the served actor's, else every one. */
export const decisionListActor = async (
  ctx: Context
): Promise<ActorDecisionsWhere | undefined> => {
  const actorId = servedActor(ctx);
  return actorId === null ? undefined : actorDecisionsWhere({ actorId });
};

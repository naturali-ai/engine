import {
  type ActorDecisionsWhere,
  actorDecisionsWhere,
} from 'src/lib/decisionActors';

/** The decisions a listing narrows to: those of `actorId`, else every one. */
export const decisionListActor = async (
  actorId: string | undefined
): Promise<ActorDecisionsWhere | undefined> => {
  return actorId === undefined ? undefined : actorDecisionsWhere({ actorId });
};

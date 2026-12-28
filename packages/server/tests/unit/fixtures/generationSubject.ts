import { db } from '../../../src/db';
import { type CallSubject, subjectOfRows } from '../../../src/lib/callSubject';

/** The subject a recorded generation's turn was admitted with. */
export const generationSubject = async (
  generationPublicId: string
): Promise<CallSubject> => {
  const generation = await db.Generation.findOne({
    where: { publicId: generationPublicId },
  });
  if (!generation) throw new Error(`no generation ${generationPublicId}`);
  return subjectOfRows({
    projectId: generation.projectId,
    agentId: generation.agentId,
    actorId: generation.startedByActorId,
    actorGroupPublicId: generation.actorGroupPublicId,
  });
};

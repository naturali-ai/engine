import { Op } from '@ttoss/postgresdb';

import { db } from '../db';

/**
 * Names `casePublicId` as the case the session of `generationId` is working
 * on. Nothing outside a session's generation. Silent: it is no activity of the
 * session's, so its `updated_at` stays.
 */
export const recordSessionCase = async (args: {
  /** The generation whose tool call reached the case (`writingGenerationOf`). */
  generationId: string | null;
  casePublicId: string;
}): Promise<void> => {
  if (!args.generationId) return;
  const generation = await db.Generation.findOne({
    where: { publicId: args.generationId },
    attributes: ['sessionId'],
  });
  if (!generation?.sessionId) return;
  const row = await db.PlaybookCase.findOne({
    where: { publicId: args.casePublicId },
    attributes: ['id'],
  });
  if (!row) return;
  const playbookCaseId = row.id as number;
  await db.Session.update(
    { playbookCaseId },
    {
      where: {
        id: generation.sessionId,
        playbookCaseId: { [Op.or]: [null, { [Op.ne]: playbookCaseId }] },
      },
      silent: true,
    }
  );
};
